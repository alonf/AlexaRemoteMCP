import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import './support/no-network.js';
import { CatalogService } from '../src/catalog-service.js';
import { CatalogStore, loadCatalogFile, parseCatalog } from '../src/catalog.js';
import { throttleBackup } from '../src/catalog-backup.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { exchange, fullFlow, startAuthServer } from './support/oauth-flow.js';
import { FakeAlexa } from './support/fake-alexa.js';
import { volumeTargetDigest } from '../src/urgent-volume.js';
import { PersonalService } from '../src/personal-service.js';
import { adminPage } from '../src/admin-page.js';

const doc = (entries: Record<string, unknown>) => JSON.stringify({ version: 1, devices: entries });

function setup(backup?: (text: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'admin-'));
  const path = join(dir, 'device-catalog.json');
  const store = new CatalogStore(parseCatalog(doc({ lamp: { category: 'light', group: 'low-risk' } })), path);
  const service = new CatalogService(store, new SqliteJournal(':memory:'), undefined, undefined, backup);
  return { path, store, service };
}

async function adminToken(s: Awaited<ReturnType<typeof startAuthServer>>) {
  const flow = await fullFlow(s, 'admin');
  assert.ok(flow.code, `expected a code, got ${flow.final}`);
  const token = await exchange(s, flow);
  assert.equal(token.status, 200, JSON.stringify(token.body));
  return token.body.access_token as string;
}

test('the admin page needs no token but its API does, and the page is locked down', async () => {
  const { service } = setup();
  const s = await startAuthServer({ adminCatalog: service });
  try {
    const page = await fetch(`${s.base}/admin/catalog`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'nonce-[^']+'/);
    assert.equal(((await page.text()).match(/lamp/g) ?? []).length, 0);
    assert.equal((await fetch(`${s.base}/admin/api/devices`)).status, 401);
    assert.equal((await fetch(`${s.base}/admin/api/catalog`, { method: 'PATCH', body: '{}' })).status, 401);
  } finally { await s.stop(); }
});

test('an admin token lists devices, edits one entry and persists it, backing up the earlier state first', async () => {
  const snapshots: string[] = [];
  const { service, path } = setup(async (text) => { snapshots.push(text); });
  const adapter = new FakeAlexa({ devices: { smarthomeDevices: [{ applianceId: 'lamp', friendlyName: 'Lamp' }, { applianceId: 'new', friendlyName: 'New' }] } });
  const s = await startAuthServer({ adminCatalog: service, adapter });
  try {
    const bearer = { authorization: `Bearer ${await adminToken(s)}`, 'content-type': 'application/json' };
    const list = (await (await fetch(`${s.base}/admin/api/devices`, { headers: bearer })).json()) as { devices: Array<{ id: string; catalog?: unknown }> };
    assert.deepEqual(list.devices.map((d) => [d.id, d.catalog !== undefined]), [['lamp', true], ['new', false]]);

    const edit = await fetch(`${s.base}/admin/api/catalog`, { method: 'PATCH', headers: bearer, body: JSON.stringify({ set: { new: { category: 'heater', group: 'requires-approval' } } }) });
    assert.equal(edit.status, 200);
    assert.equal(snapshots.length, 1);
    assert.equal(parseCatalog(snapshots[0] ?? '').has('new'), false);
    assert.equal(loadCatalogFile(path).get('new')?.category, 'heater');

    const bad = await fetch(`${s.base}/admin/api/catalog`, { method: 'PATCH', headers: bearer, body: JSON.stringify({ set: { x: { category: 'toaster' } } }) });
    assert.equal(bad.status, 400);
    const badShape = await fetch(`${s.base}/admin/api/catalog`, { method: 'PATCH', headers: bearer, body: JSON.stringify({ remove: 'lamp' }) });
    assert.equal(badShape.status, 400);

    const replaced = await fetch(`${s.base}/admin/api/catalog`, { method: 'PUT', headers: bearer, body: doc({ only: { category: 'ac' } }) });
    assert.equal(replaced.status, 200);
    assert.deepEqual([...loadCatalogFile(path).keys()], ['only']);
    assert.equal(snapshots.length, 2);
  } finally { await s.stop(); }
});

test('if the pre-edit backup fails, nothing is changed', async () => {
  const { service, store, path } = setup(async () => { throw new Error('storage down'); });
  const s = await startAuthServer({ adminCatalog: service });
  try {
    const bearer = { authorization: `Bearer ${await adminToken(s)}`, 'content-type': 'application/json' };
    const edit = await fetch(`${s.base}/admin/api/catalog`, { method: 'PATCH', headers: bearer, body: JSON.stringify({ set: { lamp: { category: 'heater' } } }) });
    assert.equal(edit.status, 503);
    assert.equal(((await edit.json()) as { reason: string }).reason, 'backup_failed');
    assert.equal(store.get().get('lamp')?.category, 'light');
    assert.throws(() => readFileSync(path), /ENOENT/);
  } finally { await s.stop(); }
});

test('an MCP token without the admin scope, or an admin request from another client, is refused', async () => {
  const { service } = setup();
  const s = await startAuthServer({ adminCatalog: service });
  try {
    const flow = await fullFlow(s, 'read');
    const token = await exchange(s, flow);
    const read = await fetch(`${s.base}/admin/api/devices`, { headers: { authorization: `Bearer ${token.body.access_token}` } });
    assert.equal(read.status, 401);
    const edit = await fetch(`${s.base}/admin/api/catalog`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token.body.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ set: { echo: { category: 'other', speaker: { urgentBoost: true } } } }),
    });
    assert.equal(edit.status, 401);
    assert.equal(service.read().has('echo'), false);
  } finally { await s.stop(); }

  const plain = await startAuthServer();
  try {
    const flow = await fullFlow(plain, 'admin');
    assert.equal(flow.code, null, 'a server without an admin page never grants the admin scope');
  } finally { await plain.stop(); }
});

test('only the owner page can decide a personal request; an MCP client retries after approval', async () => {
  const { service } = setup();
  const key = Buffer.alloc(32, 7);
  const s = await startAuthServer({
    adminCatalog: service,
    personal: (adapter, journal) => new PersonalService(adapter, journal, key, undefined, [], journal.ownerReviews(key), 'https://owner.example/admin/catalog'),
  });
  let client: Client | undefined;
  try {
    const flow = await fullFlow(s, 'mutate');
    const token = await exchange(s, flow);
    const mcpHeaders = { authorization: `Bearer ${token.body.access_token}` };
    client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`), { requestInit: { headers: mcpHeaders } }));
    const call = () => client!.callTool({ name: 'create_list', arguments: { name: '<script>private</script>', operationKey: 'web-test-key' } });
    const requested = await call();
    assert.match(JSON.stringify(requested), /owner_approval_required/);
    const status = () => client!.callTool({ name: 'get_personal_approval_status', arguments: { operationKey: 'web-test-key' } });
    assert.match(JSON.stringify(await status()), /pending/);
    assert.equal(s.adapter.writes.length, 0);
    const path = `${s.base}/admin/api/personal-reviews`;
    assert.equal((await fetch(path)).status, 401);
    assert.equal((await fetch(path, { headers: mcpHeaders })).status, 401);
    const headers = { authorization: `Bearer ${await adminToken(s)}` };
    const list = await fetch(path, { headers });
    assert.equal(list.status, 200);
    const data = await list.json() as { reviews: Array<{ id: string; summary: string }> };
    assert.match(data.reviews[0]!.summary, /<script>private<\/script>/);
    const decisionPath = `${path}/decision`;
    const body = JSON.stringify({ id: data.reviews[0]!.id, approved: true });
    const post = (extra: Record<string, string>) => fetch(decisionPath, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', ...extra }, body });
    assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({})).status, 403);
    const results = await Promise.all([post({ origin: s.base }), post({ origin: s.base })]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    assert.equal(s.adapter.writes.length, 0);
    assert.match(JSON.stringify(await status()), /approved/);
    assert.equal(s.adapter.writes.length, 0);
    assert.match(JSON.stringify(await call()), /accepted/);
    assert.equal(s.adapter.writes.length, 1);
    assert.match(await (await fetch(`${s.base}/admin/catalog`)).text(), /description\.textContent = review\.summary/);
  } finally { await client?.close(); await s.stop(); }
});

test('the owner can edit and reload urgent boost settings through the backed-up catalog API', async () => {
  const snapshots: string[] = [];
  const { service, path } = setup(async (text) => { snapshots.push(text); });
  const adapter = new FakeAlexa({ echo: { devices: [{ serialNumber: 'echo-1', accountName: 'Test Echo', online: true }] } } as never);
  const s = await startAuthServer({ adminCatalog: service, adapter });
  try {
    const bearer = { authorization: `Bearer ${await adminToken(s)}`, 'content-type': 'application/json' };
    const speaker = { announce: true, urgent: true, volume: true, volumeMax: 65, urgentBoost: true, urgentVolume: 70 };
    const response = await fetch(`${s.base}/admin/api/catalog`, {
      method: 'PATCH', headers: bearer, body: JSON.stringify({ set: { 'echo-1': { category: 'other', speaker } } }),
    });
    assert.equal(response.status, 200);
    assert.equal(parseCatalog(snapshots[0] ?? '').has('echo-1'), false);
    assert.deepEqual(loadCatalogFile(path).get('echo-1')?.speaker, speaker);
    const list = await (await fetch(`${s.base}/admin/api/devices`, { headers: bearer })).json() as { speakers: Array<{ id: string; flags: unknown }> };
    assert.deepEqual(list.speakers.find((item) => item.id === 'echo-1')?.flags, speaker);
    const page = await (await fetch(`${s.base}/admin/catalog`)).text();
    assert.match(page, /Urgent boost/);
    assert.match(page, /Urgent target/);
  } finally { await s.stop(); }
});

test('owner catalog stores per-Echo timer and reminder permissions without changing speaker settings', async () => {
  const { service, path } = setup();
  const adapter = new FakeAlexa({ echo: { devices: [{ serialNumber: 'echo-1', deviceType: 'type-1', accountName: 'Test Echo', online: true }] } });
  const key = Buffer.alloc(32, 7);
  const s = await startAuthServer({
    adminCatalog: service, adapter,
    personal: (port, journal) => new PersonalService(port, journal, key, undefined, ['Test Echo'], journal.ownerReviews(key), 'https://owner.example/admin/catalog', () => service.read()),
  });
  try {
    const headers = { authorization: `Bearer ${await adminToken(s)}`, 'content-type': 'application/json' };
    const read = async () => await (await fetch(`${s.base}/admin/api/devices`, { headers })).json() as { speakers: Array<{ personalNotifications: boolean }> };
    assert.equal((await read()).speakers[0]?.personalNotifications, true);
    const edit = async (enabled: boolean) => fetch(`${s.base}/admin/api/catalog`, {
      method: 'PATCH', headers, body: JSON.stringify({ set: { 'echo-1': { category: 'other', personalNotifications: enabled } } }),
    });
    assert.equal((await edit(false)).status, 200);
    assert.equal((await read()).speakers[0]?.personalNotifications, false);
    assert.equal(loadCatalogFile(path).get('echo-1')?.personalNotifications, false);
    assert.equal(loadCatalogFile(path).get('echo-1')?.speaker, undefined);
    assert.equal((await edit(true)).status, 200);
    assert.equal((await read()).speakers[0]?.personalNotifications, true);
    const page = await (await fetch(`${s.base}/admin/catalog`)).text();
    assert.match(page, /Timers \/ reminders/);
    assert.equal(adapter.writes.length, 0);
  } finally { await s.stop(); }
});

test('notification checkbox saves explicit changes without creating speaker settings', async () => {
  const html = adminPage('test');
  const script = html.slice(html.indexOf('const timers = new Map();'), html.indexOf('async function loadRecovery()'));
  const cells: Array<{ child?: { checked?: boolean; onchange?: () => void } }> = [];
  let scheduled: (() => Promise<void>) | undefined;
  const changes: Array<Record<string, unknown>> = [];
  const context = {
    rows: [], entryOf: () => ({}), setStatus: () => undefined, fail: () => undefined,
    document: { createElement: () => ({}) },
    $: () => ({ textContent: '', insertRow: () => ({ insertCell: () => {
      const cell: { child?: { checked?: boolean; onchange?: () => void }; append: (value: object) => void } = { append(value) { this.child = value; } };
      cells.push(cell);
      return cell;
    } }) }),
    setTimeout: (callback: () => Promise<void>) => { scheduled = callback; return 1; },
    clearTimeout: () => undefined,
    api: async (_method: string, _path: string, body: string) => {
      changes.push(JSON.parse(body) as Record<string, unknown>);
      return { ok: true };
    },
  };
  runInNewContext(`${script}\nrenderSpeakers([{ id: 'echo-1', name: 'Test Echo', online: true, flags: {}, personalNotifications: true }]);`, context);
  const box = cells[1]?.child;
  assert.ok(box);
  assert.equal(box.checked, true);
  box.checked = false;
  box.onchange?.();
  assert.ok(scheduled);
  await scheduled();
  assert.deepEqual(changes[0], { set: { 'echo-1': { category: 'other', personalNotifications: false } } });
});

test('a burst of edits shares one snapshot', async () => {
  let taken = 0;
  let clock = 0;
  const backup = throttleBackup(async () => { taken++; }, 1000, () => clock);
  await backup('a'); clock = 500; await backup('b'); clock = 1500; await backup('c');
  assert.equal(taken, 2);
});

test('only the owner can read sanitized recovery outcomes, separately from speech', async () => {
  const { service } = setup();
  const adapter = new FakeAlexa({ echo: { devices: [{ serialNumber: 'private-serial', accountName: 'Private Speaker', online: true }] } });
  const s = await startAuthServer({ adminCatalog: service, adapter });
  try {
    const store = s.journal.volumeRecovery;
    const create = (serial: string) => {
      const record = store.create({ operationId: randomUUID(), targetDigest: volumeTargetDigest(serial), original: 10, boost: 70 }, new Date('2020-01-01T00:00:00Z'));
      assert.ok(record);
      return record;
    };
    const pending = create('private-serial');
    store.transition(pending.id, 'prepared', 'boost_write_accepted');
    store.extendDeadline(pending.id, new Date('2020-01-01T00:00:10Z'));
    const conflict = create('other');
    store.transition(conflict.id, 'prepared', 'conflict');
    const failed = create('failed');
    store.transition(failed.id, 'prepared', 'boost_failed');
    const unknown = create('unknown');
    store.transition(unknown.id, 'prepared', 'restore_unknown');
    const observed = create('observed');
    store.transition(observed.id, 'prepared', 'restored');

    assert.equal((await fetch(`${s.base}/admin/api/volume-recovery`)).status, 401);
    const flow = await fullFlow(s, 'read');
    const readToken = await exchange(s, flow);
    assert.equal((await fetch(`${s.base}/admin/api/volume-recovery`, { headers: { authorization: `Bearer ${readToken.body.access_token}` } })).status, 401);
    const headers = { authorization: `Bearer ${await adminToken(s)}` };
    const response = await fetch(`${s.base}/admin/api/volume-recovery`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    assert.doesNotMatch(text, /private-serial|Private Speaker|audible|playback|credential/);
    const data = JSON.parse(text) as { records: Array<{ id: string; targetRef: string; boost: string; restore: string; overdue: boolean }> };
    const byId = (id: string) => data.records.find((row) => row.id === id);
    assert.equal(byId(pending.id)?.boost, 'accepted');
    assert.equal(byId(pending.id)?.restore, 'pending');
    assert.equal(byId(pending.id)?.overdue, true);
    assert.equal(byId(conflict.id)?.restore, 'conflict');
    assert.equal(byId(failed.id)?.boost, 'failed');
    assert.equal(byId(unknown.id)?.restore, 'unknown');
    assert.equal(byId(observed.id)?.boost, 'observed');
    assert.equal(byId(observed.id)?.restore, 'observed');
    const devices = await (await fetch(`${s.base}/admin/api/devices`, { headers })).json() as { speakers: Array<{ recoveryRef: string }> };
    assert.equal(devices.speakers[0]?.recoveryRef, byId(pending.id)?.targetRef);
  } finally { await s.stop(); }
});

test('only the owner can acknowledge a settled legacy recovery, without Alexa calls or a restoration claim', async () => {
  const { service } = setup();
  const s = await startAuthServer({ adminCatalog: service });
  try {
    const old = new Date(Date.now() - 10 * 60_000);
    const operation = await s.journal.begin('speech-urgent:emergency', {}, [], old);
    const store = s.journal.volumeRecovery;
    const record = store.create({ operationId: operation.operationId, targetDigest: volumeTargetDigest('echo-1'), original: 10, boost: 70 }, old);
    assert.ok(record);
    assert.equal(store.reserveSpeech(record.id, operation.operationId, 15_000), true);
    assert.equal(store.transition(record.id, 'prepared', 'boost_write_accepted', old), true);
    const body = JSON.stringify({ id: record.id, targetRef: record.targetDigest, confirmed: true });
    const path = `${s.base}/admin/api/volume-recovery/acknowledge`;
    const request = (headers: Record<string, string>, content = body) => fetch(path, { method: 'POST', headers, body: content });
    assert.equal((await request({})).status, 401);
    const readFlow = await fullFlow(s, 'read');
    const readToken = await exchange(s, readFlow);
    assert.equal((await request({ authorization: `Bearer ${readToken.body.access_token}` })).status, 401);
    const headers = { authorization: `Bearer ${await adminToken(s)}`, 'content-type': 'application/json' };
    assert.equal((await request({ ...headers, origin: 'https://other.example' })).status, 403);
    assert.equal((await request(headers, JSON.stringify({ id: record.id, targetRef: record.targetDigest }))).status, 400);
    assert.equal((await request(headers)).status, 409, 'an unfinished speech operation cannot be acknowledged');
    await s.journal.end(operation.operationId, { status: 'accepted' }, old);
    assert.equal((await request(headers, JSON.stringify({ id: record.id, targetRef: volumeTargetDigest('other'), confirmed: true }))).status, 409);
    const acknowledge = store.ownerAcknowledge.bind(store);
    store.ownerAcknowledge = () => { throw new Error('disk failure'); };
    assert.equal((await request(headers)).status, 503);
    assert.equal(store.get(record.id)?.active, true);
    store.ownerAcknowledge = acknowledge;
    const status = await (await fetch(`${s.base}/admin/api/volume-recovery`, { headers })).json() as { records: Array<{ canAcknowledge: boolean }> };
    assert.equal(status.records[0]?.canAcknowledge, true);
    const before = s.adapter.calls.length;
    const responses = await Promise.all([request(headers), request(headers)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    assert.equal(s.adapter.calls.length, before);
    assert.equal(store.get(record.id)?.phase, 'owner_acknowledged');
    assert.equal(store.get(record.id)?.active, false);
    assert.equal(store.speeches(record.id)[0]?.state, 'reserved');
    const after = await (await fetch(`${s.base}/admin/api/volume-recovery`, { headers })).json() as { records: Array<{ boost: string; restore: string; speechUnresolved: boolean; canAcknowledge: boolean }> };
    assert.deepEqual(after.records.map(({ boost, restore, speechUnresolved, canAcknowledge }) => ({ boost, restore, speechUnresolved, canAcknowledge })),
      [{ boost: 'accepted', restore: 'owner_acknowledged', speechUnresolved: true, canAcknowledge: false }]);
    assert.equal(store.expireCompleted(new Date()), 0);
    assert.ok(store.get(record.id), 'acknowledgement audit record is retained');
  } finally { await s.stop(); }
});

test('acknowledgement rejects recent, in-flight, unknown and unrelated recoveries', async () => {
  const { service } = setup();
  const s = await startAuthServer({ adminCatalog: service });
  try {
    const old = new Date(Date.now() - 10 * 60_000);
    const store = s.journal.volumeRecovery;
    for (const kind of ['recent', 'inflight', 'unknown', 'wrong-phase', 'missing-operation'] as const) {
      const operation = await s.journal.begin('speech-urgent:emergency', {}, [], old);
      const record = store.create({ operationId: operation.operationId, targetDigest: volumeTargetDigest(kind), original: 10, boost: 70 }, old);
      assert.ok(record);
      store.reserveSpeech(record.id, operation.operationId, 15_000);
      store.transition(record.id, 'prepared', kind === 'wrong-phase' ? 'boost_unknown' : 'boost_write_accepted', kind === 'recent' ? new Date() : old);
      if (kind === 'inflight') store.beginSpeech(record.id, operation.operationId, old);
      if (kind !== 'missing-operation') await s.journal.end(operation.operationId, { status: kind === 'unknown' ? 'unknown' : 'accepted' }, old);
      assert.equal(store.ownerAcknowledge(record.id, record.targetDigest), false, kind);
      assert.equal(store.get(record.id)?.active, true);
    }
    assert.equal(s.adapter.calls.length, 0);
  } finally { await s.stop(); }
});

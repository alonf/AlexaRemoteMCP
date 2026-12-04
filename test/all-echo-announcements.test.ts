import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import './support/no-network.js';
import { AllEchoAnnouncementService } from '../src/all-echo-announcement-service.js';
import { SpeechService } from '../src/speech-service.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { createAdminHandler } from '../src/admin-api.js';
import { CatalogService } from '../src/catalog-service.js';
import { CatalogStore, parseCatalog } from '../src/catalog.js';
import { createHttpServer } from '../src/http-server.js';
import { FakeAlexa } from './support/fake-alexa.js';

function setup() {
  const clock = { at: new Date('2026-01-01T09:00:00Z') };
  const inventory = { devices: [
    { serialNumber: 'one', accountName: 'Kitchen', online: true, deviceFamily: 'ECHO' },
    { serialNumber: 'two', accountName: 'Office', online: true, deviceFamily: 'ECHO' },
    { serialNumber: 'group', accountName: 'Everywhere', online: true, deviceFamily: 'WHA', clusterMembers: ['one', 'two'] },
    { serialNumber: 'unknown', accountName: 'Unknown', online: true },
    { serialNumber: 'offline', accountName: 'Bedroom', online: false, deviceFamily: 'ECHO' },
  ] };
  const adapter = new FakeAlexa({ echo: inventory, write: () => ({ status: 'response_received', body: { success: true } }) });
  const journal = new SqliteJournal(':memory:');
  const store = journal.allEchoAnnouncements(Buffer.alloc(32, 31));
  const blocked = new Set<string>();
  const speech = new SpeechService(adapter, journal, { policy: 'approve', targets: ['*'], sharedLimit: 20,
    masterDisabled: (_principal, echo) => blocked.has(echo.serial) }, undefined, () => clock.at);
  const service = new AllEchoAnnouncementService(store, speech, async () => 'Albert', '/admin/catalog', () => clock.at);
  const context = (operationKey = 'all-echo-key') => ({ principal: 'owner', client: 'albert', operationKey });
  return { clock, inventory, adapter, journal, store, service, speech, context, blocked };
}

test('one owner approval freezes individual Echoes and a batch is sent at most once', async () => {
  const s = setup();
  try {
    const request = await s.service.announce(s.context(), 'Hello');
    assert.equal(request.status, 'owner_approval_required');
    assert.deepEqual(request.included?.map((target) => target.name), ['Kitchen', 'Office']);
    assert.deepEqual(request.excluded?.map((target) => target.reason), ['speaker_group', 'speaker_type_unknown', 'offline']);
    const pending = s.service.pending('owner');
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.text, 'Hello');
    assert.equal(s.service.decide('other-owner', pending[0]!.id, true), false);
    assert.equal(s.service.decide('owner', pending[0]!.id, true), true);
    assert.equal((await s.service.announce(s.context(), 'Different')).status, 'key_conflict');
    s.inventory.devices.push({ serialNumber: 'new', accountName: 'New', online: true, deviceFamily: 'ECHO' });
    s.blocked.add('two');
    const [first, second] = await Promise.all([
      s.service.announce(s.context(), 'Hello'), s.service.announce(s.context(), 'Hello'),
    ]);
    assert.ok([first.status, second.status].includes('completed'));
    assert.deepEqual(s.adapter.writes.map((call) => call.args), [[['one'], 'announce', 'Hello']]);
    const replay = await s.service.announce(s.context(), 'Hello');
    assert.equal(replay.status, 'completed');
    assert.equal(replay.batchStatus, 'accepted');
    assert.equal(replay.playback, 'unconfirmed');
    assert.ok(replay.targets?.some((target) => target.name === 'Kitchen' && target.status === 'uncertain'));
    assert.ok(replay.targets?.some((target) => target.name === 'Office' && target.status === 'skipped'));
    assert.equal(s.adapter.writes.length, 1);
    const history = s.service.history('owner');
    assert.equal(history.length, 1);
    assert.equal(history[0]?.clientName, 'Albert');
    assert.equal(history[0]?.batchStatus, 'accepted');
    assert.equal(history[0]?.playback, 'unconfirmed');
    assert.doesNotMatch(JSON.stringify(history), /Hello/);
    assert.deepEqual(s.service.history('other-owner'), []);
  } finally { s.journal.close(); }
});

test('unapproved, declined, expired and interrupted requests never dispatch', async () => {
  const s = setup();
  try {
    await s.service.announce(s.context(), 'Hello');
    assert.equal(s.adapter.writes.length, 0);
    const id = s.service.pending('owner')[0]!.id;
    assert.equal(s.service.decide('owner', id, false), true);
    assert.equal((await s.service.announce(s.context(), 'Hello')).status, 'declined');
    await s.service.announce(s.context('expired-key'), 'Hello');
    s.clock.at = new Date('2026-01-02T09:00:00Z');
    assert.equal((await s.service.announce(s.context('expired-key'), 'Hello')).status, 'expired');
    await s.service.announce(s.context('crashed-key'), 'Hello');
    assert.equal(s.service.decide('owner', s.service.pending('owner')[0]!.id, true), true);
    assert.ok(s.store.claim(s.context('crashed-key'), 'Hello', s.clock.at));
    s.service.recover();
    assert.equal((await s.service.announce(s.context('crashed-key'), 'Hello')).status, 'unknown');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('a changed state without owner approval does not authorize dispatch', async () => {
  const s = setup();
  try {
    await s.service.announce(s.context(), 'Hello');
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void };
    db.exec("UPDATE all_echo_announcements SET state = 'approved'");
    await assert.rejects(() => s.service.announce(s.context(), 'Hello'));
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('an uncertain Alexa response is reported honestly and is never resent', async () => {
  const s = setup();
  try {
    s.adapter.speak = async (...args) => {
      s.adapter.calls.push({ method: 'speak', args });
      throw new Error('simulated timeout');
    };
    await s.service.announce(s.context(), 'Hello');
    assert.equal(s.service.decide('owner', s.service.pending('owner')[0]!.id, true), true);
    const result = await s.service.announce(s.context(), 'Hello');
    assert.equal(result.batchStatus, 'unknown');
    assert.ok(result.targets?.some((target) => target.name === 'Kitchen' && target.status === 'uncertain'));
    assert.equal((await s.service.announce(s.context(), 'Hello')).batchStatus, 'unknown');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('a speaker name cannot redirect an approved serial to another target', async () => {
  const s = setup();
  try {
    s.inventory.devices[0]!.accountName = 'two';
    await s.service.announce(s.context(), 'Hello');
    assert.equal(s.service.decide('owner', s.service.pending('owner')[0]!.id, true), true);
    const result = await s.service.announce(s.context(), 'Hello');
    assert.equal(result.batchStatus, 'accepted');
    assert.deepEqual(s.adapter.writes[0]?.args, [['one', 'two'], 'announce', 'Hello']);
  } finally { s.journal.close(); }
});

test('a pending request is encrypted, bound to its connection, and survives reopening the journal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'all-echo-'));
  const path = join(dir, 'journal.sqlite');
  const key = Buffer.alloc(32, 31);
  const now = new Date('2026-01-01T09:00:00Z');
  const context = { principal: 'private-owner', client: 'private-client', operationKey: 'private-key' };
  let journal = new SqliteJournal(path);
  try {
    let store = journal.allEchoAnnouncements(key);
    store.create(context, 'private-message', 'private-assistant', [{ id: 'private-id', name: 'private-name' }], [], now);
    const db = new DatabaseSync(path);
    try {
      assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM all_echo_announcements').all()), /private-/);
    } finally { db.close(); }
    journal.close();
    journal = new SqliteJournal(path);
    store = journal.allEchoAnnouncements(key);
    const pending = store.pending('private-owner', now);
    assert.equal(pending[0]?.payload.text, 'private-message');
    assert.equal(store.decide('private-owner', pending[0]!.id, true, now), true);
    assert.equal(store.get({ ...context, client: 'other-client' }, 'private-message', now), undefined);
    assert.equal(store.claim({ ...context, client: 'other-client' }, 'private-message', now), undefined);
    assert.ok(store.claim(context, 'private-message', now));
    journal.close();
    journal = new SqliteJournal(path);
    store = journal.allEchoAnnouncements(key);
    store.recover(now);
    assert.equal(store.get(context, 'private-message', now)?.state, 'unknown');
    assert.equal(store.claim(context, 'private-message', now), undefined);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true });
  }
});

test('failed claim persistence cannot send an announcement', async () => {
  const s = setup();
  try {
    await s.service.announce(s.context(), 'Hello');
    assert.equal(s.service.decide('owner', s.service.pending('owner')[0]!.id, true), true);
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void };
    db.exec(`CREATE TRIGGER fail_claim BEFORE UPDATE ON all_echo_announcements
      WHEN NEW.state = 'dispatching' BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END`);
    await assert.rejects(() => s.service.announce(s.context(), 'Hello'));
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('only the owner can approve an MCP request and approval is bound to the requesting connection', async () => {
  const s = setup();
  const catalog = new CatalogService(new CatalogStore(parseCatalog('{"version":1,"devices":{}}')), s.journal, undefined);
  let base = '';
  const adminServer = createServer((request, response) => { void handler(request, response); });
  await new Promise<void>((resolve) => adminServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(adminServer.address() as AddressInfo).port}`;
  const handler = createAdminHandler({
    baseUrl: base, adapter: s.adapter, catalog, volumeRecovery: s.journal.volumeRecovery, sessionHealth: () => 'usable',
    authenticate: async (request) => request.headers.authorization === 'Bearer owner'
      ? { token: '', clientId: 'admin', scopes: ['admin'], extra: { principal: 'owner' } }
      : request.headers.authorization === 'Bearer other'
        ? { token: '', clientId: 'admin', scopes: ['admin'], extra: { principal: 'other' } } : undefined,
    ownerAccountId: 'owner', allEchoAnnouncements: s.service,
  });
  const mcpServer = createHttpServer({
    adapter: s.adapter, sessionHealth: () => 'usable', allowedOrigins: [], resourceMetadataUrl: 'https://example.test/metadata',
    authenticate: async (request) => {
      const token = request.headers.authorization?.replace('Bearer ', '');
      return token ? { token, clientId: token === 'other-client' ? 'other-client' : 'albert',
        scopes: token === 'read' ? ['read'] : ['mutate'], extra: { principal: 'owner' } } : undefined;
    },
    speech: s.speech, allEchoAnnouncements: s.service,
  });
  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/mcp`;
  const call = async (token: string) => {
    const response = await fetch(url, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'announce_all_echoes', arguments: { text: 'Hello', operationKey: 'mcp-echo-key', approved: true } } }),
    });
    const body = await response.json() as { result: { isError?: boolean; content?: Array<{ text: string }> } };
    return { result: body.result, data: body.result.content?.[0]?.text ? JSON.parse(body.result.content[0].text) as { status?: string } : undefined };
  };
  const admin = (path: string, method: string, token: string, origin: string, body?: unknown) =>
    fetch(`${base}/admin/api/all-echo-announcements${path}`, {
      method, headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  try {
    assert.equal((await call('read')).result.isError, true);
    assert.equal((await call('write')).data?.status, 'owner_approval_required');
    assert.equal(s.adapter.writes.length, 0);
    const id = s.service.pending('owner')[0]!.id;
    assert.equal((await admin('', 'GET', 'other', base)).status, 403);
    assert.equal((await admin('/decision', 'POST', 'owner', 'https://other.example', { id, approved: true })).status, 403);
    assert.equal((await admin('/decision', 'POST', 'other', base, { id, approved: true })).status, 403);
    assert.equal((await admin('/decision', 'POST', 'owner', base, { id, approved: true })).status, 200);
    assert.equal((await call('other-client')).data?.status, 'owner_approval_required');
    assert.equal(s.adapter.writes.length, 0);
    assert.equal((await call('write')).data?.status, 'completed');
    assert.equal((await call('write')).data?.status, 'completed');
    assert.equal(s.adapter.writes.length, 1);
  } finally {
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    await new Promise<void>((resolve) => adminServer.close(() => resolve()));
    s.journal.close();
  }
});

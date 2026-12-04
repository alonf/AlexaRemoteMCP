import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import './support/no-network.js';
import { createAdminHandler, type AdminOptions } from '../src/admin-api.js';
import { CatalogService } from '../src/catalog-service.js';
import { CatalogStore, parseCatalog } from '../src/catalog.js';
import { PersonalService } from '../src/personal-service.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { FakeAlexa } from './support/fake-alexa.js';
import { exchange, fullFlow, startAuthServer } from './support/oauth-flow.js';
import { StandingGrantAdmin } from '../src/standing-grant-admin.js';
import { SpeechService } from '../src/speech-service.js';

async function setup() {
  const key = Buffer.alloc(32, 31);
  const journal = new SqliteJournal(':memory:');
  const adapter = new FakeAlexa({
    echo: { devices: [{ serialNumber: 'echo-a', deviceType: 'type-a', accountName: 'Synthetic Echo', online: true, deviceOwnerCustomerId: 'customer-a', clusterMembers: [] }] },
    lists: [{ listId: 'list-a', listName: 'Synthetic List' }],
  });
  const personal = new PersonalService(adapter, journal, key, undefined, ['echo-a']);
  const catalog = new CatalogService(new CatalogStore(parseCatalog('{"version":1,"devices":{}}')), journal, undefined);
  const grants = journal.standingGrants(key);
  const speech = new SpeechService(adapter, journal, { policy: 'approve', targets: ['echo-a'],
    clientPermission: (context, target, action) => grants.speechPermission(context.principal, context.client, target.serial, action).mode,
  }, undefined);
  let base = '';
  const server = createServer((request, response) => { void handler(request, response); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const handler = createAdminHandler({
    baseUrl: base, catalog, adapter, personal, volumeRecovery: journal.volumeRecovery, sessionHealth: () => 'usable',
    authenticate: async (request) => {
      if (!['Bearer owner', 'Bearer other-owner'].includes(request.headers.authorization ?? '')) return undefined;
      return { token: '', clientId: 'admin', scopes: ['admin'], extra: { principal: request.headers.authorization === 'Bearer owner' ? 'owner' : 'other-owner' } };
    },
    grants, speech, ownerAccountId: 'owner',
    grantConnections: async () => [{ id: 'client-a', name: 'Synthetic Client' }],
  } as AdminOptions);
  const request = (path: string, method = 'GET', body?: unknown, overrides: Record<string, string> = {}) =>
    fetch(`${base}/admin/api/personal-grants${path}`, {
      method, headers: { authorization: 'Bearer owner', origin: base, 'content-type': 'application/json', ...overrides },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { request, journal, adapter, personal, speech, base, stop: () => new Promise<void>((resolve) => server.close(() => { journal.close(); resolve(); })) };
}

test('owner speech permission reads and edits share one connection-bound setting', async () => {
  const s = await setup();
  try {
    const body = { client: 'client-a', target: 'echo-a', action: 'announce', mode: 'allow', revision: 0 };
    assert.equal((await s.request('/speech-permissions', 'POST', body, { authorization: 'Bearer other-owner' })).status, 403);
    assert.equal((await s.request('/speech-permissions', 'POST', body, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.request('/speech-permissions', 'POST', { ...body, client: 'unverified' })).status, 400);
    assert.equal((await s.request('/speech-permissions', 'POST', body)).status, 200);
    assert.equal((await s.request('/speech-permissions', 'POST', body)).status, 400);
    const selected = await (await s.request('/speech-permissions?client=client-a')).json() as {
      devices: Array<{ permissions: { announce: { mode: string; status: string; revision: number } } }>;
    };
    const all = await (await s.request('/speech-permissions')).json() as {
      connections: Array<{ devices: typeof selected.devices }>;
    };
    assert.deepEqual(selected.devices[0]?.permissions.announce, all.connections[0]?.devices[0]?.permissions.announce);
    assert.deepEqual(selected.devices[0]?.permissions.announce, {
      mode: 'allow', revision: 1, status: 'Allowed', reason: 'Allowed by the connection setting and owner-wide restrictions.',
    });
    assert.equal((await s.speech.say({ principal: 'owner', client: 'client-a' }, {
      text: 'Synthetic test', mode: 'announce', devices: ['echo-a'],
    })).status, 'accepted');
  } finally { await s.stop(); }
});

test('per-device notification and scheduled grants use existing scopes without widening other targets', async () => {
  const s = await setup();
  try {
    const read = async () => (await (await s.request('/permission-matrix?client=client-a')).json()) as {
      devices: Array<{ notification: { target: string; generalGrant: boolean; revision: number; reminder: { status: string }; timer: { status: string } };
        scheduled: { target: string; standing: boolean; revision: number; status: string } }>;
    };
    const initial = (await read()).devices[0]!;
    assert.equal(initial.notification.reminder.status, 'Ask');
    assert.equal(initial.notification.timer.status, 'Ask');
    assert.equal(initial.scheduled.status, 'Ask');
    const grants = s.journal.standingGrants(Buffer.alloc(32, 31));
    grants.replaceEchoGrant('owner', 'client-a', { mode: 'selected', targets: ['existing-target'], recurring: true }, new Date());
    const grant = { client: 'client-a', policy: 'echo-notifications', target: initial.notification.target, allowed: true,
      revision: grants.policyRevision('owner', 'client-a', 'echo-notifications') };
    assert.equal((await s.request('/target-grant', 'POST', grant, { authorization: 'Bearer other-owner' })).status, 403);
    assert.equal((await s.request('/target-grant', 'POST', grant)).status, 200);
    assert.equal((await s.request('/target-grant', 'POST', grant)).status, 400);
    const current = grants.listPolicies('owner').find((item) => item.policy === 'echo-notifications')!;
    assert.deepEqual(current.targets, [initial.notification.target, 'existing-target'].sort());
    assert.equal(current.recurring, true);
    const after = (await read()).devices[0]!;
    assert.equal(after.notification.generalGrant, true);
    assert.equal(after.notification.reminder.status, 'Allowed');
    assert.equal(after.notification.timer.status, 'Allowed');
    assert.equal((await s.request('/policy', 'POST', { client: 'client-a', target: initial.notification.target,
      task: 'create-timer', override: 'deny' })).status, 200);
    assert.equal((await read()).devices[0]!.notification.timer.status, 'Off');
    assert.equal((await s.request('/target-grant', 'POST', {
      client: 'client-a', policy: 'scheduled-announcements', target: initial.scheduled.target, allowed: true, revision: initial.scheduled.revision,
    })).status, 200);
    assert.equal((await read()).devices[0]!.scheduled.status, 'Allowed');
    const revision = (await read()).devices[0]!.notification.revision;
    assert.equal((await s.request('/target-grant', 'POST', { ...grant, allowed: false, revision })).status, 200);
    assert.deepEqual(grants.listPolicies('owner').find((item) => item.policy === 'echo-notifications')!.targets, ['existing-target']);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.stop(); }
});

test('owner grant administration is default off, owner-only and strictly protects mutations', async () => {
  const s = await setup();
  try {
    const listed = await s.request('');
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), { grants: [] });
    assert.equal((await s.request('', 'GET', undefined, { authorization: 'Bearer mcp' })).status, 401);
    assert.equal((await s.request('', 'GET', undefined, { authorization: 'Bearer other-owner' })).status, 403);
    const scope = { client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-a'] };
    assert.equal((await s.request('/preview', 'POST', scope, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.request('/preview', 'POST', scope, { origin: '', 'content-type': 'text/plain' })).status, 403);
    assert.equal((await s.request('/preview', 'POST', { ...scope, owner: 'owner' })).status, 400);
    assert.equal((await s.request('/preview', 'POST', { ...scope, client: 'Synthetic Client' })).status, 400);
    assert.equal((await s.request('/preview', 'POST', { ...scope, recurring: true })).status, 400);
    assert.equal((await s.request('/preview', 'POST', { text: 'x'.repeat(512 * 1024) })).status, 413);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.stop(); }
});

test('only the owner can label assistants sharing a verified connection without changing grants', async () => {
  const s = await setup();
  try {
    const body = { client: 'client-a', labels: ['Albert', 'ChatGPT'] };
    assert.equal((await s.request('/assistants', 'POST', body, { authorization: 'Bearer other-owner' })).status, 403);
    assert.equal((await s.request('/assistants', 'POST', body, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.request('/assistants', 'POST', { ...body, client: 'unverified' })).status, 400);
    assert.equal((await s.request('/assistants', 'POST', { ...body, labels: ['Same', 'same'] })).status, 400);
    assert.equal((await s.request('/assistants', 'POST', body)).status, 200);
    const scope = await (await s.request('/scope')).json() as { connections: Array<{ id: string; assistantLabels: string[] }> };
    assert.deepEqual(scope.connections[0]?.assistantLabels, ['Albert', 'ChatGPT']);
    assert.deepEqual(await (await s.request('')).json(), { grants: [] });
    assert.equal((await s.request('/assistants', 'POST', { client: 'client-a', labels: [] })).status, 200);
    const cleared = await (await s.request('/scope')).json() as { connections: Array<{ assistantLabels: string[] }> };
    assert.deepEqual(cleared.connections[0]?.assistantLabels, []);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.stop(); }
});

test('actual OAuth connection discovery includes only authenticated owner clients, not caller display names or tokens', async () => {
  const journal = new SqliteJournal(':memory:');
  const catalog = new CatalogService(new CatalogStore(parseCatalog('{"version":1,"devices":{}}')), journal, undefined);
  const key = Buffer.alloc(32, 31);
  const s = await startAuthServer({ adminCatalog: catalog, grantKey: key,
    personal: (adapter, store) => new PersonalService(adapter, store, key) });
  try {
    const flow = await fullFlow(s, 'read mutate');
    const token = await exchange(s, flow);
    assert.equal(token.status, 200);
    const initialized = await fetch(`${s.base}/mcp`, { method: 'POST',
      headers: { authorization: `Bearer ${token.body.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Forged Assistant Name', version: 'test' } } }),
    });
    assert.equal(initialized.status, 200);
    await initialized.text();
    const admin = await exchange(s, await fullFlow(s, 'admin'));
    const response = await fetch(`${s.base}/admin/api/personal-grants/scope`, { headers: { authorization: `Bearer ${admin.body.access_token}` } });
    assert.equal(response.status, 200);
    const scope = await response.json() as { connections: Array<{ id: string; name: string }> };
    assert.equal(scope.connections.length, 1);
    assert.equal(scope.connections[0]?.name, 'Test Client');
    assert.doesNotMatch(JSON.stringify(scope), /Forged Assistant Name|access_token|refresh_token/);
  } finally { await s.stop(); journal.close(); }
});

test('grant drafts freeze exact IDs, reject expiry/tampering/replay and do not include later lists', async () => {
  const journal = new SqliteJournal(':memory:');
  const lists = [{ listId: 'list-a', listName: 'Same Label' }];
  let time = Date.parse('2026-01-01T00:00:00Z');
  const personal = new PersonalService(new FakeAlexa({ lists }), journal, Buffer.alloc(32, 31));
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const admin = new StandingGrantAdmin(grants, personal, async () => [{ id: 'client-a', name: 'Client' }], () => new Date(time));
  try {
    const draft = await admin.preview('owner', { client: 'client-a', policy: 'list-items', mode: 'all' });
    lists.push({ listId: 'list-new', listName: 'Same Label' });
    lists[0]!.listName = 'Renamed';
    const grant = await admin.activate('owner', { draftId: draft.id, confirmed: true });
    assert.ok('id' in grant);
    assert.equal(grants.match('owner', 'client-a', 'add-item', 'list-a')?.id, grant.id);
    assert.equal(grants.match('owner', 'client-a', 'add-item', 'list-new'), undefined);
    await assert.rejects(admin.activate('owner', { draftId: draft.id, confirmed: true }));
    const expiring = await admin.preview('owner', { client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-a'] });
    time += 5 * 60_000;
    await assert.rejects(admin.activate('owner', { draftId: expiring.id, confirmed: true }));
    const changed = await admin.preview('owner', { client: 'client-a', policy: 'list-items', mode: 'all' });
    await assert.rejects(admin.activate('owner', { draftId: changed.id, confirmed: true, targets: ['list-new'] }));
    await assert.rejects(admin.activate('other-owner', { draftId: changed.id, confirmed: true }));
    const selected = await admin.preview('owner', { client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-a'] });
    lists.splice(0, 1);
    await assert.rejects(admin.activate('owner', { draftId: selected.id, confirmed: true }));
  } finally { journal.close(); }
});

test('stale grant drafts cannot restore a revoked, replaced or returned-to-Ask policy', async () => {
  const journal = new SqliteJournal(':memory:');
  const personal = new PersonalService(new FakeAlexa({ lists: [{ listId: 'list-a', listName: 'Synthetic List' }] }), journal, Buffer.alloc(32, 31));
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const admin = new StandingGrantAdmin(grants, personal, async () => [{ id: 'client-a', name: 'Client' }]);
  try {
    const staleAfterTransientGrant = await admin.preview('owner', {
      client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-a'],
    });
    const transient = grants.replaceListGrant('owner', 'client-a', { mode: 'selected', targets: ['list-a'] }, new Date());
    assert.equal(grants.revoke('owner', transient.id, new Date()), true);
    await assert.rejects(admin.activate('owner', { draftId: staleAfterTransientGrant.id, confirmed: true }));
    assert.deepEqual(grants.listPolicies('owner'), []);

    const old = grants.replaceListGrant('owner', 'client-a', { mode: 'selected', targets: ['list-a'] }, new Date());
    const staleAfterReplacement = await admin.preview('owner', {
      client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-a'],
    });
    const replacement = grants.replaceListGrant('owner', 'client-a', { mode: 'selected', targets: ['list-a'] }, new Date());
    assert.notEqual(old.id, replacement.id);
    await assert.rejects(admin.activate('owner', { draftId: staleAfterReplacement.id, confirmed: true }));
    assert.equal(grants.listPolicies('owner')[0]?.id, replacement.id);

    const staleAfterAsk = await admin.preview('owner', {
      client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-a'],
    });
    assert.equal(grants.revoke('owner', replacement.id, new Date()), true);
    await assert.rejects(admin.activate('owner', { draftId: staleAfterAsk.id, confirmed: true }));
    assert.deepEqual(grants.listPolicies('owner'), []);
  } finally { journal.close(); }
});

test('an explicit Ask decision without an active grant invalidates an older Allow draft', async () => {
  const journal = new SqliteJournal(':memory:');
  const personal = new PersonalService(new FakeAlexa({ lists: [{ listId: 'list-a', listName: 'Synthetic List' }] }), journal, Buffer.alloc(32, 31));
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const admin = new StandingGrantAdmin(grants, personal, async () => [{ id: 'client-a', name: 'Client' }]);
  try {
    const staleAllow = await admin.preview('owner', {
      client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-a'],
    });
    const ask = await admin.preview('owner', {
      client: 'client-a', policy: 'list-items', mode: 'ask',
    });
    assert.deepEqual(grants.listPolicies('owner'), []);
    assert.deepEqual(await admin.activate('owner', { draftId: ask.id, confirmed: true }), { status: 'ask' });
    await assert.rejects(admin.activate('owner', { draftId: staleAllow.id, confirmed: true }));
    assert.deepEqual(grants.listPolicies('owner'), []);
  } finally { journal.close(); }
});

test('All eligible refuses incomplete inventories and drafts expiring during asynchronous activation are refused', async () => {
  const journal = new SqliteJournal(':memory:');
  const lists = Array.from({ length: 5000 }, (_, index) => ({ listId: `list-${index}`, listName: 'Synthetic' }));
  let time = Date.parse('2026-01-01T00:00:00Z');
  let expire = false;
  const personal = new PersonalService(new FakeAlexa({ lists }), journal, Buffer.alloc(32, 31));
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const admin = new StandingGrantAdmin(grants, personal, async () => {
    if (expire) time += 5 * 60_000;
    return [{ id: 'client-a', name: 'Client' }];
  }, () => new Date(time));
  try {
    await assert.rejects(admin.preview('owner', { client: 'client-a', policy: 'list-items', mode: 'all' }));
    const draft = await admin.preview('owner', { client: 'client-a', policy: 'list-items', mode: 'selected', targets: ['list-1'] });
    expire = true;
    await assert.rejects(admin.activate('owner', { draftId: draft.id, confirmed: true }));
    assert.deepEqual(grants.list('owner'), []);
  } finally { journal.close(); }
});

test('owner reviews an exact account-level list scope and can activate and immediately revoke without Alexa writes', async () => {
  const s = await setup();
  try {
    const scope = await s.request('/scope');
    assert.equal(scope.status, 200);
    const inventory = await scope.json() as { connections: Array<{ id: string }>; lists: Array<{ id: string }> };
    assert.deepEqual(inventory.connections.map((c) => c.id), ['client-a']);
    assert.deepEqual(inventory.lists.map((l) => l.id), ['list-a']);
    const preview = await s.request('/preview', 'POST', { client: 'client-a', policy: 'list-items', mode: 'all' });
    assert.equal(preview.status, 200);
    const draft = await preview.json() as { id: string; targets: string[] };
    assert.deepEqual(draft.targets, ['list-a']);
    assert.equal((await s.request('/activate', 'POST', { draftId: draft.id, confirmed: false })).status, 400);
    const activated = await s.request('/activate', 'POST', { draftId: draft.id, confirmed: true });
    assert.equal(activated.status, 200);
    const grant = await activated.json() as { id: string };
    assert.equal(s.journal.standingGrants(Buffer.alloc(32, 31)).match('owner', 'client-a', 'add-item', 'list-a')?.id, grant.id);
    assert.equal((await s.request('/revoke', 'POST', { id: grant.id, confirmed: true })).status, 200);
    assert.deepEqual(await (await s.request('')).json(), { grants: [] });
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.stop(); }
});

test('one Echo grant covers reminders and timers while owner-global master Disabled wins over task overrides', async () => {
  const s = await setup();
  const key = Buffer.alloc(32, 31);
  try {
    const inventory = await (await s.request('/scope')).json() as { reminders: Array<{ id: string }>; timers: Array<{ id: string }> };
    const target = inventory.reminders[0]!.id;
    assert.equal(inventory.timers[0]?.id, target);
    const preview = await s.request('/preview', 'POST', {
      client: 'client-a', policy: 'echo-notifications', mode: 'selected', targets: [target], recurring: true,
    });
    assert.equal(preview.status, 200);
    const draft = await preview.json() as { id: string; policy: string; targets: string[] };
    assert.equal(draft.policy, 'echo-notifications');
    assert.deepEqual(draft.targets, [target]);
    assert.equal((await s.request('/activate', 'POST', { draftId: draft.id, confirmed: true })).status, 200);

    assert.equal((await s.request('/policy', 'POST', { target, masterDisabled: true })).status, 200);
    const policy = s.journal.standingGrants(key);
    assert.equal(policy.decide('owner', 'client-a', 'create-reminder', target), 'disabled');
    assert.equal(policy.decide('owner', 'other-client', 'create-timer', target), 'disabled');

    assert.equal((await s.request('/policy', 'POST', {
      client: 'other-client', target, task: 'create-timer', override: 'allow',
    })).status, 400);
    assert.equal((await s.request('/policy', 'POST', {
      client: 'client-a', target: 'not-an-eligible-echo', task: 'create-timer', override: 'allow',
    })).status, 400);
    assert.equal((await s.request('/policy', 'POST', {
      client: 'client-a', target, task: 'create-timer', override: 'allow',
    })).status, 200);
    assert.equal(policy.decide('owner', 'client-a', 'create-timer', target), 'disabled');
    assert.equal((await s.request('/policy', 'POST', { target, masterDisabled: false })).status, 200);
    assert.equal(policy.decide('owner', 'client-a', 'create-timer', target), 'grant');
    assert.equal(policy.decide('owner', 'other-client', 'create-timer', target), 'approval');
    const active = await (await s.request('')).json() as { grants: Array<{ policy: string; recurring: boolean; targets: string[] }> };
    assert.equal(active.grants.length, 1);
    assert.equal(active.grants[0]?.policy, 'echo-notifications');
    assert.equal(active.grants[0]?.recurring, true);
    assert.deepEqual(active.grants[0]?.targets, [target]);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.stop(); }
});

test('all eligible Echo preview freezes the stable eligible device snapshot and never widens after inventory changes', async () => {
  const key = Buffer.alloc(32, 31);
  const journal = new SqliteJournal(':memory:');
  const devices = [
    { serialNumber: 'echo-a', deviceType: 'type-a', accountName: 'First Echo', online: true, deviceOwnerCustomerId: 'customer-a' },
  ];
  const allowed = ['echo-a'];
  const adapter = new FakeAlexa({ echo: { devices } });
  const personal = new PersonalService(adapter, journal, key, undefined, allowed);
  const grants = journal.standingGrants(key);
  const admin = new StandingGrantAdmin(grants, personal, async () => [{ id: 'client-a', name: 'Client' }]);
  try {
    const draft = await admin.preview('owner', { client: 'client-a', policy: 'echo-notifications', mode: 'all', recurring: false });
    const reviewedTargets = draft.targets;
    devices.push({ serialNumber: 'echo-b', deviceType: 'type-b', accountName: 'Second Echo', online: true, deviceOwnerCustomerId: 'customer-b' });
    allowed.push('echo-b');
    const activated = await admin.activate('owner', { draftId: draft.id, confirmed: true });
    assert.ok('targets' in activated);
    assert.deepEqual(activated.targets, reviewedTargets);
    assert.equal(activated.targets.length, 1);
    assert.equal(grants.decide('owner', 'client-a', 'create-reminder', activated.targets[0]!), 'grant');
    assert.equal(grants.decide('owner', 'client-a', 'create-timer', activated.targets[0]!), 'grant');
    const secondEcho = (await personal.grantTargets('create-reminder')).targets.find((target) => target.name === 'Second Echo');
    assert.ok(secondEcho);
    assert.equal(grants.decide('owner', 'client-a', 'create-reminder', secondEcho.id), 'approval');
    assert.equal(grants.decide('owner', 'client-a', 'create-timer', secondEcho.id), 'approval');
    assert.equal(adapter.writes.length, 0);
  } finally { journal.close(); }
});

test('an actual MCP OAuth token cannot administer grants or add grant fields through catalog edits', async () => {
  const journal = new SqliteJournal(':memory:');
  const catalog = new CatalogService(new CatalogStore(parseCatalog('{"version":1,"devices":{}}')), journal, undefined);
  const s = await startAuthServer({ adminCatalog: catalog });
  try {
    const token = await exchange(s, await fullFlow(s, 'read mutate'));
    assert.equal(token.status, 200);
    const response = await fetch(`${s.base}/admin/api/personal-grants/activate`, {
      method: 'POST', headers: { authorization: `Bearer ${token.body.access_token}`, origin: s.base, 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: true, draftId: 'synthetic' }),
    });
    assert.equal(response.status, 401);
    const edited = await catalog.update({ principal: 'owner', client: 'mcp', operationKey: 'synthetic-key' },
      { set: { 'echo-a': { category: 'other', standingGrants: { mode: 'all' } } } }, { canElicit: false });
    assert.equal(edited.status, 'rejected');
    assert.equal(edited.reason, 'invalid_change');
  } finally { await s.stop(); journal.close(); }
});

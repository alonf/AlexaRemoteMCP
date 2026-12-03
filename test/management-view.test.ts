import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './support/no-network.js';
import { createAdminHandler } from '../src/admin-api.js';
import { CatalogService } from '../src/catalog-service.js';
import { CatalogStore, parseCatalog } from '../src/catalog.js';
import { createHttpServer } from '../src/http-server.js';
import { StandingGrantAdmin } from '../src/standing-grant-admin.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { FakeAlexa } from './support/fake-alexa.js';
import { ManagementService } from '../src/management-service.js';
import { SpeechService } from '../src/speech-service.js';
import { APPROVAL_TTL_MS } from '../src/approval.js';
import { PersonalService } from '../src/personal-service.js';

async function setup() {
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const adapter = new FakeAlexa({
    devices: { smarthomeDevices: [{ applianceId: 'lamp', friendlyName: 'Lamp', deviceType: 'LIGHT' }] },
    lists: [{ listId: 'list-a', listName: 'Shopping' }],
    echo: { devices: [{ serialNumber: 'echo', deviceType: 'type-a', accountName: 'Kitchen', online: true,
      deviceOwnerCustomerId: 'owner-a', clusterMembers: [] }] },
  });
  const catalog = new CatalogService(new CatalogStore(parseCatalog(JSON.stringify({
    version: 1, devices: { lamp: { category: 'light', room: 'Kitchen', floor: 'Upper' } },
  }))), journal, undefined);
  const connections = async () => [{ id: 'client-a', name: 'Albert' }, { id: 'client-b', name: 'Other' }];
  const speech = new SpeechService(adapter, journal, { policy: 'approve', targets: ['*'],
    clientPermission: (context, target, action) => grants.speechPermission(context.principal, context.client, target.serial, action).mode,
  }, undefined);
  const personal = new PersonalService(adapter, journal, Buffer.alloc(32, 31), undefined, ['echo'],
    journal.ownerReviews(Buffer.alloc(32, 31)), 'https://owner.example/admin/catalog');
  const grantAdmin = new StandingGrantAdmin(grants, personal, connections, undefined, speech, catalog);
  const approvals = journal.managementApprovals(Buffer.alloc(32, 31), grants);
  const management = new ManagementService(grants, catalog, journal, undefined, approvals,
    async (client) => (await connections()).find((item) => item.id === client)?.name, 'https://owner.example/admin/catalog', grantAdmin);
  const mcp = createHttpServer({
    adapter, sessionHealth: () => 'usable', allowedOrigins: [], resourceMetadataUrl: 'https://example.test/metadata',
    authenticate: async (request) => {
      const token = request.headers.authorization?.replace('Bearer ', '');
      return token ? { token, clientId: token, scopes: ['read', 'mutate'], extra: { principal: 'owner' } } : undefined;
    },
    catalog, management: { grants, admin: grantAdmin, catalog, service: management },
  });
  await new Promise<void>((resolve) => mcp.listen(0, '127.0.0.1', resolve));
  const mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
  let base = '';
  const server = createServer((request, response) => { void handler(request, response); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const handler = createAdminHandler({
    baseUrl: base, adapter, catalog, volumeRecovery: journal.volumeRecovery, sessionHealth: () => 'usable',
    authenticate: async (request) => request.headers.authorization === 'Bearer owner'
      ? { token: '', clientId: 'admin', scopes: ['admin'], extra: { principal: 'owner' } }
      : request.headers.authorization === 'Bearer other'
        ? { token: '', clientId: 'admin', scopes: ['admin'], extra: { principal: 'other' } } : undefined,
    grants, grantAdmin, managementService: management, ownerAccountId: 'owner', personal, grantConnections: connections,
  });
  const call = async (client: string, name = 'get_management_settings', args: unknown = {}) => {
    const response = await fetch(mcpUrl, {
      method: 'POST', headers: { authorization: `Bearer ${client}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: args } }),
    });
    const json = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(json.result.content[0]!.text) as Record<string, unknown>; } catch { /* MCP validation errors are text */ }
    return { ...json.result, body };
  };
  const ownerRequest = (body: unknown, token = 'owner', origin = base, path = 'management-view') => fetch(`${base}/admin/api/personal-grants/${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const close = async () => {
    await Promise.all([
      new Promise<void>((resolve) => mcp.close(() => resolve())),
      new Promise<void>((resolve) => server.close(() => resolve())),
    ]);
    journal.close();
  };
  return { adapter, grants, journal, catalog, management, call, ownerRequest, base, close };
}

test('only the owner can enable management viewing for a verified connection, and revocation takes effect', async () => {
  const s = await setup();
  try {
    assert.equal((await s.call('client-a')).isError, true);
    const grant = { client: 'client-a', allowed: true, revision: 0 };
    assert.equal((await s.ownerRequest(grant, 'client-a')).status, 401);
    assert.equal((await s.ownerRequest(grant, 'other')).status, 403);
    assert.equal((await s.ownerRequest(grant, 'owner', 'https://other.example')).status, 403);
    assert.equal((await s.ownerRequest({ ...grant, client: 'unverified' })).status, 400);
    assert.equal((await s.ownerRequest({ ...grant, manage: true })).status, 400);
    assert.equal((await s.ownerRequest(grant)).status, 200);
    assert.equal((await s.call('client-b')).isError, true);
    const result = await s.call('client-a');
    assert.equal(result.isError, undefined);
    const body = JSON.stringify(result.body);
    assert.match(body, /Kitchen/);
    assert.match(body, /Upper/);
    assert.match(body, /Albert/);
    assert.doesNotMatch(body, /access_token|refresh_token|client_secret/);
    assert.equal((await s.ownerRequest({ ...grant, allowed: false, revision: 1 })).status, 200);
    assert.equal((await s.ownerRequest(grant)).status, 400);
    assert.equal((await s.call('client-a')).isError, true);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('metadata edits require an owner-delegated connection and frozen target scope, and retries do not replay', async () => {
  const s = await setup();
  try {
    const scope = { client: 'client-a', targets: ['lamp'], revision: 0 };
    const edit = { target: 'lamp', patch: { room: 'Study' }, operationKey: 'metadata-key' };
    assert.equal((await s.call('client-a', 'update_managed_device_metadata', edit)).isError, true);
    const unsafe = await s.call('client-a', 'update_device_catalog',
      { set: { lamp: { category: 'light', group: 'low-risk' } }, confirmed: true });
    assert.equal(unsafe.body.reason, 'owner_management_required');
    assert.equal(s.catalog.read().get('lamp')?.group, undefined);
    assert.equal((await s.ownerRequest(scope, 'client-a', undefined, 'management-metadata')).status, 401);
    assert.equal((await s.ownerRequest({ ...scope, targets: ['unknown'] }, 'owner', undefined, 'management-metadata')).status, 400);
    assert.equal((await s.ownerRequest(scope, 'owner', undefined, 'management-metadata')).status, 200);
    assert.equal((await s.call('client-b', 'update_managed_device_metadata', edit)).isError, true);
    const result = await s.call('client-a', 'update_managed_device_metadata', edit);
    assert.equal(result.body.status, 'saved');
    assert.equal(s.catalog.read().get('lamp')?.room, 'Study');
    assert.equal(s.catalog.read().get('lamp')?.floor, 'Upper');
    await s.catalog.adminEdit({ set: { lamp: { ...s.catalog.read().get('lamp'), room: 'New owner value' } } });
    assert.equal((await s.call('client-a', 'update_managed_device_metadata', edit)).body.status, 'saved');
    assert.equal(s.catalog.read().get('lamp')?.room, 'New owner value');
    assert.equal((await s.call('client-a', 'update_managed_device_metadata',
      { ...edit, patch: { room: 'Different' } })).body.status, 'key_conflict');
    assert.equal((await s.call('client-a', 'update_managed_device_metadata',
      { ...edit, operationKey: 'other-key', patch: { disabled: false } })).isError, true);
    assert.equal((await s.ownerRequest({ ...scope, targets: [], revision: 1 }, 'owner', undefined, 'management-metadata')).status, 200);
    assert.equal((await s.ownerRequest(scope, 'owner', undefined, 'management-metadata')).status, 400);
    assert.equal((await s.call('client-a', 'update_managed_device_metadata',
      { ...edit, operationKey: 'revoked-key' })).body.reason, 'not_authorized');
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('a settings change requires exact owner approval bound to the verified requesting connection', async () => {
  const s = await setup();
  const name = 'request_catalog_settings_change';
  const change = { operationKey: 'settings-key', set: { lamp: { category: 'light', group: 'low-risk', room: 'Kitchen', floor: 'Upper' } } };
  const decide = (id: string, token: string, origin: string) => fetch(`${s.base}/admin/api/management-approvals/decision`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ id, approved: true }),
  });
  try {
    const request = await s.call('client-a', name, { ...change, confirmed: true, approved: true });
    assert.equal(request.body.status, 'owner_approval_required');
    assert.equal(s.catalog.read().get('lamp')?.group, undefined);
    const pending = s.management.pending('owner');
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.clientName, 'Albert');
    assert.equal((await decide(pending[0]!.id, 'client-a', s.base)).status, 401);
    assert.equal((await decide(pending[0]!.id, 'other', s.base)).status, 403);
    assert.equal((await decide(pending[0]!.id, 'owner', 'https://other.example')).status, 403);
    assert.equal((await decide(pending[0]!.id, 'owner', s.base)).status, 200);
    assert.equal((await s.call('client-b', name, change)).body.status, 'owner_approval_required');
    const altered = { ...change, set: { lamp: { category: 'light', group: 'read-only' } } };
    assert.equal((await s.call('client-a', name, altered)).body.status, 'key_conflict');
    const [one, two] = await Promise.all([s.call('client-a', name, change), s.call('client-a', name, change)]);
    assert.ok([one.body.status, two.body.status].includes('completed'));
    assert.equal(s.catalog.read().get('lamp')?.group, 'low-risk');
    assert.equal((await s.call('client-a', name, change)).body.status, 'completed');
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('a client can change its own speech grant only after exact owner approval, without replay', async () => {
  const s = await setup();
  const tool = 'request_speech_permission_change';
  const request = { client: 'client-a', target: 'echo', action: 'announce', mode: 'allow', revision: 0, operationKey: 'speech-setting-1' };
  try {
    assert.equal((await s.call('client-a', tool, { ...request, confirmed: true })).body.status, 'owner_approval_required');
    assert.equal(s.grants.speechPermission('owner', 'client-a', 'echo', 'announce').mode, 'inherit');
    const pending = s.management.pending('owner')[0]!;
    assert.equal(pending.clientName, 'Albert');
    assert.deepEqual(pending.before[0]?.entry, { connection: 'Albert', action: 'announce', mode: 'inherit' });
    assert.equal(s.management.decide('other', pending.id, true), false);
    assert.equal(s.management.decide('owner', pending.id, true), true);
    assert.equal((await s.call('client-a', tool, { ...request, mode: 'off' })).body.status, 'key_conflict');
    assert.equal((await s.call('client-b', tool, request)).body.status, 'owner_approval_required');
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal(s.grants.speechPermission('owner', 'client-a', 'echo', 'announce').mode, 'allow');
    s.grants.setSpeechPermission('owner', 'client-a', 'echo', 'announce', 'off', 1, new Date());
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal(s.grants.speechPermission('owner', 'client-a', 'echo', 'announce').mode, 'off');
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('owner-scoped permission management is connection, target and action bound and cannot self-grant', async () => {
  const s = await setup();
  const path = 'management-permissions';
  const scope = { client: 'client-a', clients: ['client-b'], targets: ['echo'], actions: ['speech'], revision: 0 };
  const request = { client: 'client-b', target: 'echo', action: 'announce', mode: 'allow', revision: 0, operationKey: 'delegated-speech' };
  try {
    assert.equal((await s.ownerRequest(scope, 'other', undefined, path)).status, 403);
    assert.equal((await s.ownerRequest({ ...scope, clients: ['client-a'] }, 'owner', undefined, path)).status, 400);
    assert.equal((await s.ownerRequest({ ...scope, targets: ['unknown'] }, 'owner', undefined, path)).status, 400);
    assert.equal((await s.ownerRequest(scope, 'owner', undefined, path)).status, 200);
    assert.equal((await s.call('client-a', 'request_speech_permission_change', request)).body.status, 'completed');
    assert.equal(s.grants.speechPermission('owner', 'client-b', 'echo', 'announce').mode, 'allow');
    assert.equal((await s.call('client-a', 'request_catalog_settings_change',
      { set: { lamp: { category: 'light', room: 'Study' } }, operationKey: request.operationKey })).body.status, 'key_conflict');
    const self = { ...request, client: 'client-a', operationKey: 'delegated-self' };
    assert.equal((await s.call('client-a', 'request_speech_permission_change', self)).body.status, 'owner_approval_required');
    assert.equal(s.grants.speechPermission('owner', 'client-a', 'echo', 'announce').mode, 'inherit');
    const otherCaller = { ...request, action: 'volume', operationKey: 'other-caller' };
    assert.equal((await s.call('client-b', 'request_speech_permission_change', otherCaller)).body.status, 'owner_approval_required');
    assert.equal((await s.ownerRequest({ ...scope, clients: [], targets: [], actions: [], revision: 1 }, 'owner', undefined, path)).status, 200);
    assert.equal((await s.ownerRequest(scope, 'owner', undefined, path)).status, 400);
    assert.equal((await s.call('client-a', 'request_speech_permission_change', request)).body.status, 'completed');
    assert.equal((await s.call('client-a', 'request_speech_permission_change',
      { ...request, mode: 'off' })).body.status, 'key_conflict');
    assert.equal((await s.call('client-a', 'request_speech_permission_change',
      { ...request, action: 'volume', operationKey: 'revoked-speech' })).body.status, 'owner_approval_required');
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('permission delegation is rechecked at mutation and audit failures never replay', async () => {
  const s = await setup();
  const path = 'management-permissions';
  const scope = { client: 'client-a', clients: ['client-b'], targets: ['echo'], actions: ['speech'], revision: 0 };
  const request = { client: 'client-b', target: 'echo', action: 'announce', mode: 'allow', revision: 0, operationKey: 'delegated-revoke' };
  try {
    assert.equal((await s.ownerRequest(scope, 'owner', undefined, path)).status, 200);
    const admin = Reflect.get(s.management, 'admin') as StandingGrantAdmin;
    const original = admin.updateSpeechPermission.bind(admin);
    admin.updateSpeechPermission = async (...args) => {
      s.grants.setManagementPermissions('owner', 'client-a', { clients: [], targets: [], actions: [] }, new Date(), 1);
      return original(...args);
    };
    assert.equal((await s.call('client-a', 'request_speech_permission_change', request)).body.status, 'unknown');
    assert.equal(s.grants.speechPermission('owner', 'client-b', 'echo', 'announce').mode, 'inherit');
    admin.updateSpeechPermission = original;
    assert.equal((await s.ownerRequest({ ...scope, revision: 2 }, 'owner', undefined, path)).status, 200);
    assert.equal((await s.call('client-a', 'request_speech_permission_change', request)).body.status, 'unknown');
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void };
    db.exec(`CREATE TRIGGER fail_delegation_audit BEFORE INSERT ON standing_policy_audit
      WHEN NEW.policy = 'management-permissions' AND NEW.outcome = 'dispatch_reserved' BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
    const next = { ...request, operationKey: 'delegated-audit' };
    assert.equal((await s.call('client-a', 'request_speech_permission_change', next)).body.status, 'unknown');
    assert.equal((await s.call('client-a', 'request_speech_permission_change', next)).body.status, 'unknown');
    assert.equal(s.grants.speechPermission('owner', 'client-b', 'echo', 'announce').mode, 'inherit');
  } finally { await s.close(); }
});

test('delegated notification and scheduled scopes allow only their selected operation types', async () => {
  const s = await setup();
  try {
    assert.equal((await s.ownerRequest({ client: 'client-a', allowed: true, revision: 0 })).status, 200);
    const matrix = await s.call('client-a', 'get_effective_permissions', { client: 'client-b' });
    const device = (matrix.body.devices as Array<{
      notification: { target: string; revision: number; reminder: { revision: number } };
      scheduled: { target: string; revision: number };
    }>)[0]!;
    const scope = { client: 'client-a', clients: ['client-b'], targets: ['echo'], actions: ['notifications'], revision: 0 };
    assert.equal((await s.ownerRequest(scope, 'owner', undefined, 'management-permissions')).status, 200);
    const grant = { client: 'client-b', target: device.notification.target, policy: 'echo-notifications', allowed: true,
      revision: device.notification.revision, operationKey: 'delegated-notifications' };
    assert.equal((await s.call('client-a', 'request_target_grant_change', grant)).body.status, 'completed');
    assert.equal(s.grants.decide('owner', 'client-b', 'create-reminder', grant.target), 'grant');
    const override = { client: 'client-b', target: device.notification.target, task: 'create-reminder', override: 'deny',
      revision: device.notification.reminder.revision, operationKey: 'delegated-override' };
    assert.equal((await s.call('client-a', 'request_task_override_change', override)).body.status, 'completed');
    assert.equal(s.grants.decide('owner', 'client-b', 'create-reminder', grant.target), 'denied');
    const scheduled = { client: 'client-b', target: device.scheduled.target, policy: 'scheduled-announcements', allowed: true,
      revision: device.scheduled.revision, operationKey: 'delegated-scheduled' };
    assert.equal((await s.call('client-a', 'request_target_grant_change', scheduled)).body.status, 'owner_approval_required');
    assert.equal((await s.ownerRequest({ ...scope, actions: ['notifications', 'scheduled'], revision: 1 },
      'owner', undefined, 'management-permissions')).status, 200);
    assert.equal((await s.call('client-a', 'request_target_grant_change',
      { ...scheduled, operationKey: 'delegated-scheduled-2' })).body.status, 'completed');
    assert.ok(s.grants.listPolicies('owner').some((item) => item.client === 'client-b'
      && item.policy === 'scheduled-announcements' && item.targets.includes(scheduled.target)));
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('permission scopes remain encrypted across restart and revoke transactionally', () => {
  const dir = mkdtempSync(join(tmpdir(), 'management-scope-'));
  const path = join(dir, 'journal.sqlite');
  const key = Buffer.alloc(32, 31);
  const scope = { clients: ['private-subject'], targets: ['private-speaker'], actions: ['speech' as const] };
  let journal = new SqliteJournal(path);
  try {
    let grants = journal.standingGrants(key);
    grants.setManagementPermissions('private-owner', 'private-manager', scope, new Date(), 0);
    const version = grants.managementPermissions('private-owner', 'private-manager')!.version;
    const db = Reflect.get(journal, 'db') as { prepare: (sql: string) => { all: () => unknown } };
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM standing_management_permissions').all()), /private-|speech/);
    journal.close();
    journal = new SqliteJournal(path);
    grants = journal.standingGrants(key);
    assert.deepEqual(grants.managementPermissions('private-owner', 'private-manager'), { ...scope, version });
    assert.equal(grants.managementPermissions('other-owner', 'private-manager'), undefined);
    assert.throws(() => journal.standingGrants(Buffer.alloc(32, 32)));
    const reopenedDb = Reflect.get(journal, 'db') as { exec: (sql: string) => void };
    reopenedDb.exec(`CREATE TRIGGER fail_scope_audit BEFORE INSERT ON standing_policy_audit
      WHEN NEW.policy = 'management-permissions' AND NEW.outcome = 'revoked' BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
    assert.throws(() => grants.setManagementPermissions('private-owner', 'private-manager',
      { clients: [], targets: [], actions: [] }, new Date(), 1));
    assert.equal(grants.managementPermissions('private-owner', 'private-manager')!.version, version);
    assert.equal(grants.policyRevision('private-owner', 'private-manager', 'management-permissions'), 1);
  } finally { journal.close(); rmSync(dir, { recursive: true }); }
});

test('owner changes invalidate an approved speech permission request', async () => {
  const s = await setup();
  const tool = 'request_speech_permission_change';
  const request = { client: 'client-a', target: 'echo', action: 'volume', mode: 'allow', revision: 0, operationKey: 'speech-setting-2' };
  try {
    assert.equal((await s.call('client-a', tool, request)).body.status, 'owner_approval_required');
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    s.grants.setSpeechPermission('owner', 'client-a', 'echo', 'volume', 'off', 0, new Date());
    assert.equal((await s.call('client-a', tool, request)).body.reason, 'settings_changed');
    assert.equal(s.grants.speechPermission('owner', 'client-a', 'echo', 'volume').mode, 'off');
  } finally { await s.close(); }
});

test('settings approval history is owner-only, encrypted, bounded and separate from pending requests', async () => {
  const s = await setup();
  try {
    const request = { client: 'client-a', target: 'echo', action: 'volume', mode: 'allow', revision: 0, operationKey: 'history-request' };
    assert.equal((await s.call('client-a', 'request_speech_permission_change', request)).body.status, 'owner_approval_required');
    assert.equal(s.management.history('owner').length, 0);
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    assert.equal((await s.call('client-a', 'request_speech_permission_change', request)).body.status, 'completed');
    const history = s.management.history('owner');
    assert.equal(history.length, 1);
    assert.equal(history[0]?.state, 'completed');
    assert.equal(history[0]?.clientName, 'Albert');
    assert.equal(s.management.history('other').length, 0);
    const response = await fetch(`${s.base}/admin/api/management-approvals/history`, { headers: { authorization: 'Bearer owner' } });
    assert.equal(response.status, 200);
    assert.equal((await fetch(`${s.base}/admin/api/management-approvals/history`, { headers: { authorization: 'Bearer other' } })).status, 403);
    const db = Reflect.get(s.journal, 'db') as { prepare: (sql: string) => { all: () => unknown; run: (...args: unknown[]) => unknown } };
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM management_approval_history').all()), /Albert|client-a|echo|volume/);
    db.prepare('UPDATE management_approval_history SET retain_until = ?').run(0);
    assert.equal(s.management.history('owner').length, 0);
    assert.equal((await s.call('client-a', 'request_speech_permission_change', request)).body.status, 'completed');
  } finally { await s.close(); }
});

test('diagnostic audit maps known references to names and remains owner-only', async () => {
  const s = await setup();
  try {
    s.grants.setSpeechPermission('owner', 'client-a', 'echo', 'announce', 'allow', 0, new Date());
    const url = `${s.base}/admin/api/personal-grants/audit`;
    const response = await fetch(url, { headers: { authorization: 'Bearer owner' } });
    assert.equal(response.status, 200);
    const body = await response.json() as { records: Array<{ connection?: string; target?: string; policy: string }> };
    assert.ok(body.records.some((row) => row.policy === 'speech:announce' && row.connection === 'Albert' && row.target === 'Kitchen'));
    assert.doesNotMatch(JSON.stringify(body), /client-a|"echo"/);
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer other' } })).status, 403);
  } finally { await s.close(); }
});

test('personal approval history is visible only to the owner with a named connection', async () => {
  const s = await setup();
  try {
    const now = new Date();
    const reviews = s.journal.ownerReviews(Buffer.alloc(32, 31));
    const context = { principal: 'owner', client: 'client-a', operationKey: 'personal-history' };
    reviews.request(context, 'hash', 'precondition', 'create a timer', now);
    assert.equal(reviews.decide('owner', reviews.list('owner', now)[0]!.id, false, now), true);
    const url = `${s.base}/admin/api/personal-reviews/history`;
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer other' } })).status, 403);
    const response = await fetch(url, { headers: { authorization: 'Bearer owner' } });
    const body = await response.json() as { reviews: Array<{ clientName: string; state: string; summary: string }> };
    assert.equal(body.reviews[0]?.clientName, 'Albert');
    assert.equal(body.reviews[0]?.state, 'declined');
    assert.equal(body.reviews[0]?.summary, 'create a timer');
  } finally { await s.close(); }
});

test('MCP target grant changes need owner approval and share the console scope', async () => {
  const s = await setup();
  try {
    assert.equal((await s.call('client-a', 'get_effective_permissions', { client: 'client-a' })).isError, true);
    assert.equal((await s.ownerRequest({ client: 'client-a', allowed: true, revision: 0 })).status, 200);
    const read = await s.call('client-a', 'get_effective_permissions', { client: 'client-a' });
    const devices = read.body.devices as Array<{ id: string; notification: { target: string; revision: number; reminder: { status: string } };
      scheduled: { target: string; revision: number } }>;
    const request = { client: 'client-a', policy: 'echo-notifications', target: devices[0]!.notification.target,
      allowed: true, revision: devices[0]!.notification.revision, operationKey: 'target-grant-1' };
    const tool = 'request_target_grant_change';
    assert.equal((await s.call('client-a', tool, request)).body.status, 'owner_approval_required');
    assert.equal(s.grants.decide('owner', 'client-a', 'create-reminder', request.target), 'approval');
    const pending = s.management.pending('owner')[0]!;
    const details = pending.after[0]?.entry as { connection: string; action: string; allowed: boolean; reminderOverride: string; timerOverride: string };
    assert.equal(details.connection, 'Albert');
    assert.equal(details.action, 'standing grant for reminders and timers');
    assert.equal(details.allowed, true);
    assert.equal(details.reminderOverride, 'inherit');
    assert.equal(details.timerOverride, 'inherit');
    assert.equal(s.management.decide('owner', pending.id, true), true);
    assert.equal((await s.call('client-a', tool, { ...request, allowed: false })).body.status, 'key_conflict');
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal(s.grants.decide('owner', 'client-a', 'create-reminder', request.target), 'grant');
    const changed = await s.call('client-a', 'get_effective_permissions', { client: 'client-a' });
    const updated = (changed.body.devices as typeof devices)[0]!;
    assert.equal(updated.notification.reminder.status, 'Allowed');
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('a change to a task override invalidates an approved reminder and timer grant', async () => {
  const s = await setup();
  try {
    assert.equal((await s.ownerRequest({ client: 'client-a', allowed: true, revision: 0 })).status, 200);
    const read = await s.call('client-a', 'get_effective_permissions', { client: 'client-a' });
    const device = (read.body.devices as Array<{ notification: { target: string; revision: number } }>)[0]!;
    const request = { client: 'client-a', policy: 'echo-notifications', target: device.notification.target,
      allowed: true, revision: device.notification.revision, operationKey: 'grant-override-change' };
    assert.equal((await s.call('client-a', 'request_target_grant_change', request)).body.status, 'owner_approval_required');
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    s.grants.setTaskOverride('owner', 'client-a', request.target, 'create-timer', 'deny', new Date());
    assert.equal((await s.call('client-a', 'request_target_grant_change', request)).body.reason, 'settings_changed');
    assert.equal(s.grants.decide('owner', 'client-a', 'create-reminder', request.target), 'approval');
  } finally { await s.close(); }
});

test('master notification changes require exact owner approval and reject stale ABA changes', async () => {
  const s = await setup();
  try {
    assert.equal((await s.ownerRequest({ client: 'client-a', allowed: true, revision: 0 })).status, 200);
    const read = await s.call('client-a', 'get_effective_permissions', { client: 'client-a' });
    const notification = (read.body.devices as Array<{ notification: { target: string; masterRevision: number } }>)[0]!.notification;
    const request = { target: notification.target, masterDisabled: true, revision: notification.masterRevision, operationKey: 'master-notification' };
    const tool = 'request_master_notification_change';
    assert.equal((await s.call('client-a', tool, request)).body.status, 'owner_approval_required');
    assert.equal(s.grants.masterDisabled('owner', request.target), false);
    const pending = s.management.pending('owner')[0]!;
    assert.equal((pending.after[0]?.entry as { scope: string }).scope, 'All connections on this Echo');
    assert.equal(s.management.decide('other', pending.id, true), false);
    assert.equal(s.management.decide('owner', pending.id, true), true);
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal(s.grants.masterDisabled('owner', request.target), true);
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    const next = { ...request, masterDisabled: false, revision: 1, operationKey: 'master-notification-2' };
    assert.equal((await s.call('client-a', tool, next)).body.status, 'owner_approval_required');
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    s.grants.setMasterDisabled('owner', request.target, false, new Date());
    s.grants.setMasterDisabled('owner', request.target, true, new Date());
    assert.equal((await s.call('client-a', tool, next)).body.reason, 'settings_changed');
    assert.equal(s.grants.masterDisabled('owner', request.target), true);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('complete list and recurring reminder grants require exact owner approval and freeze the target set', async () => {
  const s = await setup();
  const tool = 'request_policy_grant_change';
  try {
    assert.equal((await s.ownerRequest({ client: 'client-a', allowed: true, revision: 0 })).status, 200);
    const read = await s.call('client-a');
    const lists = read.body.lists as Array<{ id: string; name: string }>;
    const connections = read.body.connections as Array<{ id: string; policyRevisions: Record<string, number> }>;
    const connection = connections.find((item) => item.id === 'client-a')!;
    const request = { client: 'client-a', policy: 'list-items', mode: 'all', targets: lists.map((item) => item.id),
      recurring: false, revision: connection.policyRevisions['list-items'], operationKey: 'list-policy-approval' };
    assert.equal((await s.call('client-a', tool, request)).body.status, 'owner_approval_required');
    assert.equal(s.grants.decide('owner', 'client-a', 'add-item', 'list-a'), 'approval');
    const pending = s.management.pending('owner')[0]!;
    assert.equal((pending.after[0]?.entry as { name: string }).name, 'Shopping');
    assert.equal(s.management.decide('owner', pending.id, true), true);
    s.adapter.lists = async () => [{ listId: 'list-a', listName: 'Shopping' }, { listId: 'list-b', listName: 'Later' }];
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal(s.grants.decide('owner', 'client-a', 'add-item', 'list-a'), 'grant');
    assert.equal(s.grants.decide('owner', 'client-a', 'add-item', 'list-b'), 'approval');
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal((await s.call('client-a', tool, { ...request, targets: ['list-a', 'list-b'] })).body.status, 'key_conflict');
    const echoes = read.body.echoes as Array<{ id: string }>;
    const recurrence = { client: 'client-a', policy: 'echo-notifications', mode: 'selected',
      targets: [echoes[0]!.id], recurring: true, revision: connection.policyRevisions['echo-notifications'],
      operationKey: 'recurring-policy-approval' };
    assert.equal((await s.call('client-a', tool, recurrence)).body.status, 'owner_approval_required');
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    assert.equal((await s.call('client-a', tool, recurrence)).body.status, 'completed');
    assert.equal(s.grants.listPolicies('owner').find((item) => item.policy === 'echo-notifications')?.recurring, true);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('assistant labels change only after exact owner approval and do not change permissions', async () => {
  const s = await setup();
  try {
    const request = { client: 'client-b', labels: ['Guest assistant'], revision: 0, operationKey: 'assistant-label-review' };
    const tool = 'request_assistant_labels_change';
    assert.equal((await s.call('client-a', tool, request)).body.status, 'owner_approval_required');
    assert.deepEqual(s.grants.assistantLabels('owner', 'client-b'), []);
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    assert.equal((await s.call('client-a', tool, { ...request, labels: ['Changed'] })).body.status, 'key_conflict');
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.deepEqual(s.grants.assistantLabels('owner', 'client-b'), ['Guest assistant']);
    assert.equal(s.grants.speechPermission('owner', 'client-b', 'echo', 'announce').mode, 'inherit');
    assert.equal((await s.call('client-a', tool, request)).body.status, 'completed');
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('MCP task overrides require exact owner approval and cannot create a general grant', async () => {
  const s = await setup();
  try {
    assert.equal((await s.ownerRequest({ client: 'client-a', allowed: true, revision: 0 })).status, 200);
    const matrix = await s.call('client-a', 'get_effective_permissions', { client: 'client-a' });
    const device = (matrix.body.devices as Array<{ notification: { target: string; timer: { revision: number } } }>)[0]!;
    const input = { client: 'client-a', target: device.notification.target, task: 'create-timer', override: 'allow',
      revision: device.notification.timer.revision, operationKey: 'task-override-1' };
    const tool = 'request_task_override_change';
    assert.equal((await s.call('client-a', tool, input)).body.status, 'owner_approval_required');
    assert.equal(s.grants.taskOverride('owner', 'client-a', input.target, 'create-timer'), undefined);
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    assert.equal((await s.call('client-a', tool, { ...input, override: 'deny' })).body.status, 'key_conflict');
    assert.equal((await s.call('client-a', tool, input)).body.status, 'completed');
    assert.equal(s.grants.decide('owner', 'client-a', 'create-timer', input.target), 'approval');
    assert.equal((await s.call('client-a', tool, input)).body.status, 'completed');
    const stale = { ...input, override: 'deny', revision: 1, operationKey: 'task-override-2' };
    assert.equal((await s.call('client-a', tool, stale)).body.status, 'owner_approval_required');
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    s.grants.replaceEchoGrant('owner', 'client-a', { mode: 'selected', targets: [input.target] }, new Date());
    assert.equal((await s.call('client-a', tool, stale)).body.reason, 'settings_changed');
    assert.equal(s.grants.taskOverride('owner', 'client-a', input.target, 'create-timer'), 'allow');
    assert.equal(s.adapter.writes.length, 0);
  } finally { await s.close(); }
});

test('an uncertain speech settings result is never replayed', async () => {
  const s = await setup();
  const tool = 'request_speech_permission_change';
  const request = { client: 'client-a', target: 'echo', action: 'announce', mode: 'allow', revision: 0, operationKey: 'speech-setting-3' };
  try {
    assert.equal((await s.call('client-a', tool, request)).body.status, 'owner_approval_required');
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void };
    db.exec(`CREATE TRIGGER fail_completion BEFORE INSERT ON standing_policy_audit
      WHEN NEW.policy = 'management-change' AND NEW.outcome = 'completed' BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
    assert.equal((await s.call('client-a', tool, request)).body.status, 'unknown');
    assert.equal(s.grants.speechPermission('owner', 'client-a', 'echo', 'announce').revision, 1);
    assert.equal((await s.call('client-a', tool, request)).body.status, 'unknown');
    assert.equal(s.grants.speechPermission('owner', 'client-a', 'echo', 'announce').revision, 1);
  } finally { await s.close(); }
});

test('settings approval expiry and failed approval audit do not authorize a change', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const grants = journal.standingGrants(Buffer.alloc(32, 31));
    const approvals = journal.managementApprovals(Buffer.alloc(32, 31), grants);
    const now = new Date('2026-01-01T10:00:00Z');
    const context = { principal: 'owner', client: 'client', operationKey: 'expiry-key' };
    const change = { set: { lamp: { category: 'light' } } };
    approvals.create(context, { clientId: 'client', clientName: 'Client', change,
      before: [{ id: 'lamp', entry: null }], after: [{ id: 'lamp', entry: change.set.lamp }] }, approvals.precondition('snapshot'), now);
    const id = approvals.pending('owner', now)[0]!.id;
    const db = Reflect.get(journal, 'db') as { exec: (sql: string) => void };
    db.exec(`CREATE TRIGGER fail_decision BEFORE INSERT ON standing_policy_audit
      WHEN NEW.policy = 'management-change' AND NEW.outcome = 'approved' BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
    assert.throws(() => approvals.decide('owner', id, true, now));
    assert.equal(approvals.get(context, change, now)?.state, 'pending');
    const expired = new Date(now.getTime() + APPROVAL_TTL_MS);
    assert.equal(approvals.decide('owner', id, true, expired), false);
    assert.equal(approvals.get(context, change, expired)?.state, 'expired');
  } finally { journal.close(); }
});

test('owner-approved settings changes fail closed if the catalog changes or a decision is forged', async () => {
  const s = await setup();
  const context = { principal: 'owner', client: 'client-a', operationKey: 'stale-settings' };
  const change = { set: { lamp: { category: 'light', group: 'low-risk' } } };
  try {
    assert.equal((await s.management.requestOwnerChange(context, change)).status, 'owner_approval_required');
    assert.equal(s.management.decide('owner', s.management.pending('owner')[0]!.id, true), true);
    await s.catalog.adminEdit({ set: { lamp: { category: 'light', description: 'Owner changed this' } } });
    assert.equal((await s.management.requestOwnerChange(context, change)).reason, 'settings_changed');
    assert.equal(s.catalog.read().get('lamp')?.group, undefined);
    const forged = { ...context, operationKey: 'forged-settings' };
    await s.management.requestOwnerChange(forged, change);
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void };
    db.exec("UPDATE management_approvals SET state = 'approved' WHERE state = 'pending'");
    await assert.rejects(() => s.management.requestOwnerChange(forged, change));
    assert.equal(s.catalog.read().get('lamp')?.group, undefined);
  } finally { await s.close(); }
});

test('approved settings review survives restart privately and interrupted changes never replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'management-review-'));
  const path = join(dir, 'journal.sqlite');
  const key = Buffer.alloc(32, 31);
  const now = new Date('2026-01-01T10:00:00Z');
  const context = { principal: 'private-owner', client: 'private-client', operationKey: 'private-key' };
  const change = { set: { 'private-device': { category: 'light', description: 'private-comment' } } };
  const payload = { clientId: context.client, clientName: 'private-assistant', change,
    before: [{ id: 'private-device', entry: null }], after: [{ id: 'private-device', entry: change.set['private-device'] }] };
  let journal = new SqliteJournal(path);
  try {
    let grants = journal.standingGrants(key);
    let store = journal.managementApprovals(key, grants);
    const snapshot = store.precondition('catalog snapshot');
    store.create(context, payload, snapshot, now);
    const db = Reflect.get(journal, 'db') as { prepare: (sql: string) => { all: () => unknown } };
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM management_approvals').all()), /private-/);
    const id = store.pending('private-owner', now)[0]!.id;
    assert.equal(store.decide('private-owner', id, true, now), true);
    journal.close();
    journal = new SqliteJournal(path);
    grants = journal.standingGrants(key);
    store = journal.managementApprovals(key, grants);
    assert.equal(store.get(context, change, now)?.state, 'approved');
    assert.equal(store.claim({ ...context, client: 'other' }, change, snapshot, now), false);
    assert.equal(store.claim(context, change, 'wrong-snapshot', now), false);
    assert.equal(store.claim(context, change, snapshot, now), true);
    journal.close();
    journal = new SqliteJournal(path);
    grants = journal.standingGrants(key);
    store = journal.managementApprovals(key, grants);
    store.recover(now);
    assert.equal(store.get(context, change, now)?.state, 'unknown');
    assert.equal(store.claim(context, change, snapshot, now), false);
  } finally { journal.close(); rmSync(dir, { recursive: true }); }
});

test('revocation and concurrent catalog edits prevent a delegated metadata save after backup', async () => {
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const store = new CatalogStore(parseCatalog('{"version":1,"devices":{"lamp":{"category":"light","description":"owner note"}}}'));
  let release!: () => void;
  let entered!: () => void;
  let backup = new Promise<void>((resolve) => { release = resolve; });
  let started = new Promise<void>((resolve) => { entered = resolve; });
  const catalog = new CatalogService(store, journal, undefined, undefined, async () => { entered(); await backup; });
  const service = new ManagementService(grants, catalog, journal);
  const context = { principal: 'owner', client: 'client-a', operationKey: 'metadata-first' };
  try {
    grants.setManagementMetadata('owner', 'client-a', ['lamp'], new Date());
    const first = service.editMetadata(context, { target: 'lamp', patch: { room: 'Study' } });
    await started;
    grants.setManagementMetadata('owner', 'client-a', [], new Date());
    release();
    assert.equal((await first).status, 'not_dispatched');
    assert.equal(catalog.read().get('lamp')?.room, undefined);
    assert.equal(catalog.read().get('lamp')?.description, 'owner note');

    backup = new Promise<void>((resolve) => { release = resolve; });
    started = new Promise<void>((resolve) => { entered = resolve; });
    grants.setManagementMetadata('owner', 'client-a', ['lamp'], new Date());
    const second = service.editMetadata({ ...context, operationKey: 'metadata-second' }, { target: 'lamp', patch: { room: 'Study' } });
    await started;
    store.replace(parseCatalog('{"version":1,"devices":{"lamp":{"category":"light","description":"changed by owner"}}}'));
    release();
    assert.equal((await second).status, 'not_dispatched');
    assert.equal(catalog.read().get('lamp')?.description, 'changed by owner');
    assert.equal(catalog.read().get('lamp')?.room, undefined);
  } finally { journal.close(); }
});

test('a metadata change whose final journal write fails is not replayed', async () => {
  const s = await setup();
  try {
    s.grants.setManagementMetadata('owner', 'client-a', ['lamp'], new Date());
    const end = s.journal.end.bind(s.journal);
    s.journal.end = async () => { throw new Error('simulated persistence failure'); };
    const context = { principal: 'owner', client: 'client-a', operationKey: 'metadata-uncertain' };
    const request = { target: 'lamp', patch: { room: 'Study' } };
    assert.equal((await s.management.editMetadata(context, request)).status, 'unknown');
    assert.equal(s.catalog.read().get('lamp')?.room, 'Study');
    s.journal.end = end;
    await s.catalog.adminEdit({ set: { lamp: { ...s.catalog.read().get('lamp'), room: 'Owner value' } } });
    assert.equal((await s.management.editMetadata(context, request)).status, 'unknown');
    assert.equal(s.catalog.read().get('lamp')?.room, 'Owner value');
  } finally { await s.close(); }
});

test('revocation while inventory is loading prevents the management response', async () => {
  const s = await setup();
  try {
    s.grants.setManagementView('owner', 'client-a', true, new Date());
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    s.adapter.smartHomeDevices = async () => {
      entered();
      await gate;
      return { smarthomeDevices: [] };
    };
    const pending = s.call('client-a');
    await started;
    s.grants.setManagementView('owner', 'client-a', false, new Date());
    s.grants.setManagementView('owner', 'client-a', true, new Date());
    release();
    assert.equal((await pending).isError, true);
  } finally { await s.close(); }
});

test('management viewing is encrypted, owner-bound and fails closed if its audit write fails', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const grants = journal.standingGrants(Buffer.alloc(32, 31));
    const db = Reflect.get(journal, 'db') as { exec: (sql: string) => void; prepare: (sql: string) => { all: () => unknown } };
    assert.equal(grants.canViewManagement('private-owner', 'private-client'), false);
    grants.setManagementView('private-owner', 'private-client', true, new Date());
    assert.equal(grants.canViewManagement('private-owner', 'private-client'), true);
    assert.equal(grants.canViewManagement('other-owner', 'private-client'), false);
    assert.equal(grants.canViewManagement('private-owner', 'other-client'), false);
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM standing_management_view').all()), /private-owner|private-client|allowed/);
    db.exec(`CREATE TRIGGER fail_management_audit BEFORE INSERT ON standing_policy_audit
      BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END`);
    assert.throws(() => grants.setManagementView('private-owner', 'private-client', false, new Date()));
    assert.equal(grants.canViewManagement('private-owner', 'private-client'), true);
    assert.throws(() => grants.setManagementView('private-owner', 'other-client', true, new Date()));
    assert.equal(grants.canViewManagement('private-owner', 'other-client'), false);
  } finally { journal.close(); }
});

test('management grants and their revocation survive restart and reject changed keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'management-access-'));
  const path = join(dir, 'journal.sqlite');
  const key = Buffer.alloc(32, 31);
  let journal = new SqliteJournal(path);
  try {
    let grants = journal.standingGrants(key);
    grants.setManagementView('owner', 'client-a', true, new Date());
    grants.setManagementMetadata('owner', 'client-a', ['lamp'], new Date());
    journal.close();
    journal = new SqliteJournal(path);
    assert.throws(() => journal.standingGrants(Buffer.alloc(32, 32)));
    grants = journal.standingGrants(key);
    assert.equal(grants.canViewManagement('owner', 'client-a'), true);
    assert.deepEqual(grants.managementMetadata('owner', 'client-a')?.targets, ['lamp']);
    grants.setManagementView('owner', 'client-a', false, new Date());
    grants.setManagementMetadata('owner', 'client-a', [], new Date());
    journal.close();
    journal = new SqliteJournal(path);
    grants = journal.standingGrants(key);
    assert.equal(grants.canViewManagement('owner', 'client-a'), false);
    assert.equal(grants.managementMetadata('owner', 'client-a'), undefined);
  } finally { journal.close(); rmSync(dir, { recursive: true }); }
});

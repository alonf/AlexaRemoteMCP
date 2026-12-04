import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import './support/no-network.js';
import { CatalogService } from '../src/catalog-service.js';
import { CatalogStore } from '../src/catalog.js';
import { PersonalService, type PersonalCommand, type PersonalOptions } from '../src/personal-service.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { ApprovalSigner } from '../src/approval.js';
import { parseCatalog, type Catalog } from '../src/catalog.js';
import { FakeAlexa, type FakeAlexaOptions } from './support/fake-alexa.js';
import { exchange, fullFlow, OWNER, startAuthServer } from './support/oauth-flow.js';

const key = Buffer.alloc(32, 31);
const now = new Date('2026-01-01T00:00:00Z');
const context = { principal: 'owner', client: 'client', operationKey: 'synthetic-grant-key' };

function setup(options: FakeAlexaOptions = {}, writesEnabled = true, chatConfirmation = false) {
  const devices = [{ serialNumber: 'echo-a', deviceType: 'type-a', accountName: 'Synthetic Echo', online: true, deviceOwnerCustomerId: 'customer-a' }];
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(key);
  const adapter = new FakeAlexa({ echo: { devices }, lists: [{ listId: 'list-a', listName: 'Synthetic List' }], ...options });
  let catalog: Catalog = parseCatalog('{"version":1,"devices":{}}');
  const service = new PersonalService(adapter, journal, key, () => now, ['echo-a', 'echo-new'], journal.ownerReviews(key),
    'https://owner.example/admin/catalog', () => catalog,
    { grants, writesEnabled, chatConfirmation, approvals: new ApprovalSigner(Buffer.alloc(32, 9)) } as PersonalOptions);
  return { journal, grants, adapter, service, devices, setCatalog: (next: Catalog) => { catalog = next; } };
}

async function commands(service: PersonalService): Promise<PersonalCommand[]> {
  const deviceId = (await service.notificationDevices())[0]!.id;
  return [
    { kind: 'create-reminder', deviceId, when: '2026-01-01T12:00:00+02:00', timeZone: 'Asia/Jerusalem', label: 'Synthetic reminder' },
    { kind: 'create-timer', deviceId, durationSeconds: 60, label: '' },
    { kind: 'add-item', listId: 'list-a', text: 'Synthetic item' },
  ];
}

test('one general Echo grant and a separate list grant authorize all three creation tools', async () => {
  const s = setup();
  try {
    const [reminder, timer, item] = await commands(s.service);
    assert.ok(reminder?.kind === 'create-reminder' && timer?.kind === 'create-timer' && item?.kind === 'add-item');
    const deviceId = reminder.deviceId;
    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [deviceId] }, now);
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);

    for (const [command, operationKey] of [
      [reminder, 'allowed-reminder-key'],
      [timer, 'allowed-timer-key'],
      [item, 'allowed-list-item-key'],
    ] as const) {
      const reply = await s.service.execute({ ...context, operationKey }, command);
      assert.equal(reply.status, 'accepted');
    }
    assert.equal(s.service.pendingOwnerReviewCount('owner'), 0);
    assert.equal(s.adapter.writes.length, 3);
    assert.equal((await s.service.execute({ ...context, operationKey: 'out-of-policy-create-list-key' },
      { kind: 'create-list', name: 'Synthetic list' })).status, 'owner_approval_required');
    assert.equal((await s.service.execute({ ...context, operationKey: 'out-of-policy-delete-item-key' },
      { kind: 'delete-item', listId: 'list-a', itemId: 'item-a' })).reason, 'destructive_writes_disabled');
    assert.equal(s.adapter.writes.length, 3);
  } finally { s.journal.close(); }
});

test('concurrent grant-backed calls with one operation key dispatch at most once', async () => {
  const s = setup();
  try {
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const requestContext = { ...context, operationKey: 'concurrent-grant-operation-key' };
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    const replies = await Promise.all([
      s.service.execute(requestContext, command),
      s.service.execute(requestContext, command),
    ]);
    assert.ok(replies.every((reply) => reply.status === 'accepted' || reply.status === 'unknown'));
    assert.ok(replies.some((reply) => reply.replayed));
    assert.equal(s.adapter.writes.length, 1);
    const replay = await s.service.execute(requestContext, command);
    assert.equal(replay.status, 'accepted');
    assert.equal(replay.replayed, true);
  } finally { s.journal.close(); }
});

test('changed arguments conflict and another connection cannot replay a grant-backed result', async () => {
  const s = setup();
  try {
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const requestContext = { ...context, operationKey: 'isolated-grant-operation-key' };
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    assert.equal((await s.service.execute(requestContext, command)).status, 'accepted');
    assert.equal((await s.service.execute(requestContext, { ...command, text: 'Changed item' })).status, 'key_conflict');

    const otherConnection = await s.service.execute({ ...requestContext, client: 'other-client' }, command);
    assert.equal(otherConnection.status, 'key_conflict');
    assert.equal(otherConnection.operationId, undefined);
    assert.equal(otherConnection.replayed, undefined);
    assert.equal(s.adapter.writes.length, 1);

    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    s.grants.replaceListGrant('owner', 'other-client', { mode: 'selected', targets: ['list-a'] }, now);
    const raceContext = { ...context, operationKey: 'cross-client-race-key' };
    const raced = await Promise.all([
      s.service.execute(raceContext, command),
      s.service.execute({ ...raceContext, client: 'other-client' }, command),
    ]);
    assert.equal(raced.filter((reply) => reply.status === 'accepted').length, 1);
    assert.equal(raced.filter((reply) => reply.status === 'key_conflict').length, 1);
    assert.equal(raced.filter((reply) => reply.replayed).length, 0);
    assert.equal(s.adapter.writes.length, 2);
  } finally { s.journal.close(); }
});

test('task Ask and Deny override a general Echo grant; task Allow without that grant cannot authorize', async () => {
  const s = setup();
  try {
    const [reminder, timer] = await commands(s.service);
    assert.ok(reminder?.kind === 'create-reminder' && timer?.kind === 'create-timer');
    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [reminder.deviceId] }, now);

    s.grants.setTaskOverride('owner', 'client', reminder.deviceId, 'create-reminder', 'ask', now);
    assert.equal((await s.service.execute({ ...context, operationKey: 'ask-reminder-key' }, reminder)).status, 'owner_approval_required');
    s.grants.setTaskOverride('owner', 'client', reminder.deviceId, 'create-reminder', 'allow', now);
    assert.equal((await s.service.execute({ ...context, operationKey: 'allow-reminder-key' }, reminder)).status, 'accepted');
    s.grants.setTaskOverride('owner', 'client', timer.deviceId, 'create-timer', 'deny', now);
    assert.equal((await s.service.execute({ ...context, operationKey: 'deny-timer-key' }, timer)).status, 'rejected');
    assert.equal(s.adapter.writes.length, 1);

    s.grants.revoke('owner', s.grants.listPolicies('owner').find((grant) => grant.policy === 'echo-notifications')!.id, now);
    s.grants.setTaskOverride('owner', 'client', reminder.deviceId, 'create-reminder', 'allow', now);
    assert.equal((await s.service.execute({ ...context, operationKey: 'allow-without-grant-key' }, reminder)).status, 'owner_approval_required');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('a standing grant does not replace invalid native or chat confirmation answers', async () => {
  const s = setup({}, true, true);
  try {
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    const native = await s.service.execute({ ...context, operationKey: 'invalid-native-grant-answer' }, command, {
      canElicit: true,
      requestState: 'forged-native-state',
      inputResponses: { approval: { action: 'accept', content: { approve: true } } },
    });
    assert.equal(native.status, 'rejected');
    assert.equal(native.reason, 'approval_invalid');

    const chat = await s.service.execute({ ...context, operationKey: 'invalid-chat-grant-answer' }, command, {
      canElicit: false,
      confirmation: { approvalId: 'forged-chat-state', confirmed: true },
    });
    assert.equal(chat.status, 'rejected');
    assert.equal(chat.reason, 'approval_invalid');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('grant activation preserves pending owner review and an existing decline', async () => {
  const s = setup();
  try {
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    const pendingContext = { ...context, operationKey: 'grant-activation-pending-review' };
    assert.equal((await s.service.execute(pendingContext, command)).status, 'owner_approval_required');
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    assert.equal((await s.service.execute(pendingContext, command)).status, 'owner_approval_required');
    assert.equal(s.adapter.writes.length, 0);
    const pending = s.service.pendingOwnerReviews('owner')[0]!;
    assert.equal(s.service.decideOwnerReview('owner', pending.id, true), true);
    assert.equal((await s.service.execute(pendingContext, command)).status, 'accepted');

    const activeGrant = s.grants.listPolicies('owner').find((grant) => grant.policy === 'list-items');
    assert.ok(activeGrant);
    s.grants.revoke('owner', activeGrant.id, now);
    const declinedContext = { ...context, operationKey: 'grant-activation-declined-review' };
    assert.equal((await s.service.execute(declinedContext, command)).status, 'owner_approval_required');
    const declined = s.service.pendingOwnerReviews('owner')[0]!;
    assert.equal(s.service.decideOwnerReview('owner', declined.id, false), true);
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    assert.equal((await s.service.execute(declinedContext, command)).reason, 'owner_declined');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('a web-selected request still requires owner review despite a matching grant', async () => {
  const s = setup();
  try {
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const requestContext = { ...context, operationKey: 'web-channel-grant-key' };
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    assert.equal((await s.service.execute(requestContext, command, { canElicit: false, channel: 'web' })).status, 'owner_approval_required');
    assert.equal(s.adapter.writes.length, 0);
    const pending = s.service.pendingOwnerReviews('owner')[0]!;
    assert.equal(s.service.decideOwnerReview('owner', pending.id, true), true);
    assert.equal((await s.service.execute(requestContext, command, { canElicit: false, channel: 'web' })).status, 'accepted');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('valid repeating reminders are rejected without approval or dispatch while the protected route is unverified', async () => {
  const s = setup();
  try {
    const deviceId = (await s.service.notificationDevices())[0]!.id;
    const base = {
      kind: 'create-reminder' as const, deviceId,
      when: '2026-01-05T07:00:00+02:00', timeZone: 'Asia/Jerusalem', label: 'Synthetic repeat',
    };
    const schedules = [
      { pattern: 'daily' as const },
      { pattern: 'weekdays' as const },
      { pattern: 'weekly' as const, weekdays: ['MO', 'WE'] as const },
    ];
    for (const [index, repeat] of schedules.entries()) {
      if (index === 1) {
        s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [deviceId], recurring: true }, now);
      }
      const request = Object.assign({ ...base }, { repeat });
      const requestContext = { ...context, operationKey: `repeat-schedule-${index}-key` };
      const rejected = {
        status: 'rejected', reason: 'recurring_reminders_unavailable',
      };
      assert.deepEqual(await s.service.execute(requestContext, request), rejected);
      assert.deepEqual(await s.service.execute(requestContext, request), rejected);
    }
    assert.equal(s.service.pendingOwnerReviewCount('owner'), 0);
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('invalid repeat rules and incompatible start dates are rejected before approval', async () => {
  const s = setup();
  try {
    const deviceId = (await s.service.notificationDevices())[0]!.id;
    const base = {
      kind: 'create-reminder' as const, deviceId,
      when: '2026-01-05T07:00:00+02:00', timeZone: 'Asia/Jerusalem', label: 'Synthetic repeat',
    };
    const invalid = [
      { repeat: { pattern: 'weekly', weekdays: [] } },
      { repeat: { pattern: 'weekly', weekdays: ['MO', 'MO'] } },
      { repeat: { pattern: 'weekly', weekdays: ['MO'] }, when: '2026-01-06T07:00:00+02:00' },
      { repeat: { pattern: 'weekdays' }, when: '2026-01-03T07:00:00+02:00' },
      { repeat: { pattern: 'daily', weekdays: ['MO'] } },
      { repeat: { pattern: 'weekly' } },
    ];
    for (const [index, fields] of invalid.entries()) {
      const request = Object.assign({ ...base }, fields) as unknown as PersonalCommand;
      assert.equal((await s.service.execute({ ...context, operationKey: `invalid-repeat-${index}-key` }, request)).status, 'rejected');
    }

    const validDst = Object.assign({
      ...base, when: '2026-11-01T01:30:00-05:00', timeZone: 'America/New_York',
    }, { repeat: { pattern: 'weekly' as const, weekdays: ['SU'] as const } });
    const validDstReply = await s.service.execute({ ...context, operationKey: 'dst-repeat-valid-key' }, validDst);
    assert.equal(validDstReply.reason, 'recurring_reminders_unavailable');
    const invalidDst = Object.assign({
      ...base, when: '2026-03-08T02:30:00-05:00', timeZone: 'America/New_York',
    }, { repeat: { pattern: 'weekly' as const, weekdays: ['SU'] as const } });
    assert.equal((await s.service.execute({ ...context, operationKey: 'dst-repeat-invalid-key' }, invalidDst)).status, 'rejected');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('repeat start-day validation uses the requested timezone rather than the host timezone', async () => {
  const s = setup();
  const originalTimezone = process.env.TZ;
  try {
    const deviceId = (await s.service.notificationDevices())[0]!.id;
    for (const [index, hostTimezone] of ['Pacific/Honolulu', 'Asia/Tokyo'].entries()) {
      process.env.TZ = hostTimezone;
      const base = {
        kind: 'create-reminder' as const, deviceId,
        when: '2026-01-05T00:30:00+02:00', timeZone: 'Asia/Jerusalem', label: 'Synthetic repeat',
      };
      const valid = Object.assign({ ...base }, { repeat: { pattern: 'weekly' as const, weekdays: ['MO'] as const } });
      const invalid = Object.assign({ ...base }, { repeat: { pattern: 'weekly' as const, weekdays: ['SU'] as const } });
      assert.equal((await s.service.execute({ ...context, operationKey: `host-timezone-valid-${index}` }, valid)).reason,
        'recurring_reminders_unavailable');
      assert.equal((await s.service.execute({ ...context, operationKey: `host-timezone-invalid-${index}` }, invalid)).reason,
        'invalid_reminder_schedule');
    }
  } finally {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
    s.journal.close();
  }
});

test('omitted and explicit direct reminder intent share one approval binding', async () => {
  const s = setup();
  try {
    const deviceId = (await s.service.notificationDevices())[0]!.id;
    const requestContext = { ...context, operationKey: 'direct-intent-compatibility-key' };
    const reminder = {
      kind: 'create-reminder' as const, deviceId,
      when: '2026-01-01T10:00:00+02:00', timeZone: 'Asia/Jerusalem', label: 'Synthetic direct',
    };
    const explicitDirect = Object.assign({ ...reminder }, { intent: 'direct' }) as unknown as PersonalCommand;
    assert.equal((await s.service.execute(requestContext, reminder)).status, 'owner_approval_required');
    assert.equal((await s.service.execute(requestContext, explicitDirect)).status, 'owner_approval_required');
    const pending = s.service.pendingOwnerReviews('owner');
    assert.equal(pending.length, 1);
    assert.equal(s.service.decideOwnerReview('owner', pending[0]!.id, true), true);
    assert.equal((await s.service.execute(requestContext, explicitDirect)).status, 'accepted');
    const proactive = Object.assign({ ...reminder }, { intent: 'proactive-copy' }) as unknown as PersonalCommand;
    assert.equal((await s.service.execute(requestContext, proactive)).status, 'key_conflict');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('client-declared proactive copies need a grant but no home flag or presence metadata', async () => {
  const s = setup();
  try {
    const deviceId = (await s.service.notificationDevices())[0]!.id;
    const base = {
      kind: 'create-reminder' as const, deviceId,
      when: '2026-01-01T10:00:00+02:00', timeZone: 'Asia/Jerusalem', label: 'Synthetic proactive',
      intent: 'proactive-copy',
    };
    const claims: unknown[] = [
      undefined,
      true,
      { state: 'home', observedAt: '2020-01-01T00:00:00Z' },
      { state: 'unknown' },
      { state: 'home', observedAt: '2026-01-01T00:00:00Z' },
    ];
    for (const [index, presence] of claims.entries()) {
      const request = Object.assign({ ...base }, presence === undefined ? {} : { presence, home: true }) as unknown as PersonalCommand;
      const reply = await s.service.execute({ ...context, operationKey: `proactive-no-grant-${index}` }, request);
      assert.equal(reply.status, 'skipped');
      assert.equal(JSON.stringify(reply).includes('bridge-verified'), false);
    }
    assert.equal(s.service.pendingOwnerReviewCount('owner'), 0);
    assert.equal(s.adapter.writes.length, 0);

    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [deviceId] }, now);
    const withoutHomeFlag = Object.assign({ ...base }, { intent: 'proactive-copy' }) as unknown as PersonalCommand;
    const accepted = await s.service.execute({ ...context, operationKey: 'proactive-without-home-flag' }, withoutHomeFlag);
    assert.equal(accepted.status, 'accepted');
    assert.equal(JSON.stringify(accepted).includes('bridge-verified'), false);
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('proactive reminders enforce Jerusalem scheduled-time boundaries and report delegated context', async () => {
  const s = setup();
  const originalTimezone = process.env.TZ;
  try {
    const deviceId = (await s.service.notificationDevices())[0]!.id;
    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [deviceId] }, now);
    const cases = [
      ['2026-01-01T08:59:59+02:00', 'skipped'],
      ['2026-01-01T09:00:00+02:00', 'accepted'],
      ['2026-01-01T23:59:59+02:00', 'accepted'],
      ['2026-01-02T00:00:00+02:00', 'skipped'],
    ] as const;
    for (const [index, [when, expected]] of cases.entries()) {
      const reply = await s.service.execute({ ...context, operationKey: `proactive-boundary-${index}` }, {
        kind: 'create-reminder', deviceId, when, timeZone: 'Asia/Jerusalem', label: 'Synthetic boundary',
        intent: 'proactive-copy',
      });
      assert.equal(reply.status, expected);
      assert.deepEqual(reply.context, { intent: 'client-declared', presence: 'client-delegated' });
    }

    for (const [index, hostTimezone] of ['Pacific/Honolulu', 'Asia/Tokyo'].entries()) {
      process.env.TZ = hostTimezone;
      for (const [dateIndex, when] of ['2026-03-29T09:00:00+03:00', '2026-10-25T09:00:00+02:00'].entries()) {
        const reply = await s.service.execute({ ...context, operationKey: `proactive-dst-${index}-${dateIndex}` }, {
          kind: 'create-reminder', deviceId, when, timeZone: 'Asia/Jerusalem', label: 'Synthetic DST',
          intent: 'proactive-copy',
        });
        assert.equal(reply.status, 'accepted');
        assert.deepEqual(reply.context, { intent: 'client-declared', presence: 'client-delegated' });
      }
    }
    const direct = await s.service.execute({ ...context, operationKey: 'direct-before-window' }, {
      kind: 'create-reminder', deviceId, when: '2026-01-01T08:59:59+02:00',
      timeZone: 'Asia/Jerusalem', label: 'Synthetic direct', intent: 'direct',
    });
    assert.equal(direct.status, 'accepted');
    assert.equal(s.adapter.writes.length, 7);
  } finally {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
    s.journal.close();
  }
});

test('proactive copies skip revoked, disabled, unavailable, invalid and unsupported repeat cases without prompts or writes', async () => {
  const s = setup();
  let approvalPrompts = 0;
  s.service.onApprovalRequested = () => { approvalPrompts += 1; };
  try {
    const deviceId = (await s.service.notificationDevices())[0]!.id;
    const request = (overrides: Record<string, unknown> = {}) => Object.assign({
      kind: 'create-reminder' as const, deviceId,
      when: '2026-01-01T10:00:00+02:00', timeZone: 'Asia/Jerusalem', label: 'Synthetic skip',
      intent: 'proactive-copy' as const,
    }, overrides) as unknown as PersonalCommand;
    const execute = (operationKey: string, overrides: Record<string, unknown> = {}) =>
      s.service.execute({ ...context, operationKey }, request(overrides));

    assert.equal((await execute('proactive-skip-no-grant')).status, 'skipped');
    const grant = s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [deviceId] }, now);
    s.grants.revoke('owner', grant.id, now);
    assert.equal((await execute('proactive-skip-revoked')).status, 'skipped');

    assert.equal((await execute('proactive-skip-unavailable-target', { deviceId: 'f'.repeat(64) })).status, 'skipped');
    assert.equal((await execute('proactive-skip-invalid-time', {
      when: '2026-01-01T08:30:00+02:00',
    })).status, 'skipped');
    assert.equal((await execute('proactive-skip-invalid-timezone', {
      timeZone: 'America/New_York', when: '2026-01-01T10:00:00-05:00',
    })).status, 'skipped');

    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [deviceId] }, now);
    assert.equal((await execute('proactive-skip-no-repeat-grant', {
      repeat: { pattern: 'daily' },
    })).status, 'skipped');
    assert.equal((await execute('proactive-skip-repeat-time', {
      when: '2026-01-01T08:30:00+02:00', repeat: { pattern: 'daily' },
    })).status, 'skipped');
    assert.equal((await execute('proactive-skip-repeat-zone', {
      timeZone: 'America/New_York', when: '2026-01-01T10:00:00-05:00',
      repeat: { pattern: 'daily' },
    })).status, 'skipped');

    s.grants.setMasterDisabled('owner', deviceId, true, now);
    assert.equal((await execute('proactive-skip-master-disabled')).status, 'skipped');
    assert.equal(s.service.pendingOwnerReviewCount('owner'), 0);
    assert.equal(approvalPrompts, 0);
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('master Disabled denies a previously approved Echo write before Alexa dispatch', async () => {
  const s = setup();
  try {
    const reminder = (await commands(s.service))[0]!;
    assert.equal(reminder.kind, 'create-reminder');
    const requestContext = { ...context, operationKey: 'disabled-approved-key' };
    assert.equal((await s.service.execute(requestContext, reminder)).status, 'owner_approval_required');
    const pending = s.service.pendingOwnerReviews('owner')[0]!;
    assert.equal(s.service.decideOwnerReview('owner', pending.id, true), true);
    s.grants.setMasterDisabled('owner', reminder.deviceId, true, now);
    const audit = s.grants.audit.bind(s.grants);
    let disabledAttemptAudited = false;
    s.grants.audit = (owner, client, policy, target, grant, outcome, at, operationId) => {
      if (client === 'client' && policy === 'create-reminder' && target === reminder.deviceId && outcome === 'disabled') {
        disabledAttemptAudited = true;
      }
      audit(owner, client, policy, target, grant, outcome, at, operationId);
    };
    assert.equal((await s.service.execute(requestContext, reminder)).status, 'rejected');
    assert.equal(disabledAttemptAudited, true);
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('revocation after policy evaluation but before dispatch prevents a grant-backed write', async () => {
  const s = setup();
  try {
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    const grant = s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const decide = s.grants.decide.bind(s.grants);
    let revoked = false;
    s.grants.decide = (owner, client, operation, target, recurring) => {
      const result = decide(owner, client, operation, target, recurring);
      if (result === 'grant' && !revoked) {
        queueMicrotask(() => { revoked = true; s.grants.revoke('owner', grant.id, now); });
      }
      return result;
    };
    const reply = await s.service.execute({ ...context, operationKey: 'revoked-before-dispatch-key' }, command);
    assert.equal(revoked, true);
    assert.notEqual(reply.status, 'accepted');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('master Disabled activated after policy evaluation prevents dispatch', async () => {
  const s = setup();
  try {
    const command = (await commands(s.service))[0]!;
    assert.equal(command.kind, 'create-reminder');
    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [command.deviceId] }, now);
    const decide = s.grants.decide.bind(s.grants);
    let disabled = false;
    s.grants.decide = (owner, client, operation, target, recurring) => {
      const result = decide(owner, client, operation, target, recurring);
      if (result === 'grant' && !disabled) {
        queueMicrotask(() => { disabled = true; s.grants.setMasterDisabled('owner', command.deviceId, true, now); });
      }
      return result;
    };
    const reply = await s.service.execute({ ...context, operationKey: 'disabled-before-dispatch-key' }, command);
    assert.equal(disabled, true);
    assert.notEqual(reply.status, 'accepted');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('current device-catalog notification eligibility is rechecked after preparation and before dispatch', async () => {
  const s = setup();
  try {
    const command = (await commands(s.service))[0]!;
    assert.equal(command.kind, 'create-reminder');
    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [command.deviceId] }, now);
    const decide = s.grants.decide.bind(s.grants);
    let disabled = false;
    let eligibilityAudited = false;
    const audit = s.grants.audit.bind(s.grants);
    s.grants.audit = (owner, client, policy, target, grant, outcome, at, operationId) => {
      if (outcome === 'target_ineligible' && target === command.deviceId) eligibilityAudited = true;
      audit(owner, client, policy, target, grant, outcome, at, operationId);
    };
    s.grants.decide = (owner, client, operation, target, recurring) => {
      const result = decide(owner, client, operation, target, recurring);
      if (result === 'grant' && !disabled) {
        queueMicrotask(() => {
          disabled = true;
          s.setCatalog(parseCatalog(JSON.stringify({ version: 1, devices: {
            'echo-a': { category: 'other', personalNotifications: false },
          } })));
        });
      }
      return result;
    };
    const reply = await s.service.execute({ ...context, operationKey: 'catalog-disabled-before-dispatch' }, command);
    assert.equal(disabled, true);
    assert.notEqual(reply.status, 'accepted');
    assert.equal(eligibilityAudited, true);
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('grant authorization is durably audited before dispatch and audit failure prevents the write', async () => {
  const s = setup();
  try {
    const active = s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const audit = s.grants.audit.bind(s.grants);
    const write = s.adapter.personalWrite.bind(s.adapter);
    const events: Array<{ client?: string; operation?: string; target?: string; grantId?: string; outcome: string; operationId?: string }> = [];
    s.grants.audit = (owner, client, policy, target, grant, outcome, at, operationId) => {
      events.push({
        ...(client ? { client } : {}),
        ...(policy ? { operation: policy } : {}),
        ...(target ? { target } : {}),
        ...(grant ? { grantId: grant.id } : {}),
        outcome,
        ...(operationId ? { operationId } : {}),
      });
      audit(owner, client, policy, target, grant, outcome, at, operationId);
    };
    s.adapter.personalWrite = async (command) => {
      assert.ok(events.some((event) => event.outcome === 'dispatch_reserved' && event.operationId));
      return write(command);
    };
    assert.equal((await s.service.execute({ ...context, operationKey: 'audited-write-key' },
      { kind: 'add-item', listId: 'list-a', text: 'Item' })).status, 'accepted');
    const reservation = events.find((event) => event.outcome === 'dispatch_reserved');
    assert.deepEqual(reservation && {
      client: reservation.client,
      operation: reservation.operation,
      target: reservation.target,
      grantId: reservation.grantId,
    }, { client: 'client', operation: 'add-item', target: 'list-a', grantId: active.id });
    assert.ok(reservation?.operationId);
    assert.ok(events.some((event) => event.outcome === 'accepted' && event.operationId === reservation.operationId));
    assert.equal(s.adapter.writes.length, 1);

    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    s.adapter.personalWrite = write;
    s.grants.audit = (owner, client, policy, target, grant, outcome, at, operationId) => {
      if (outcome === 'dispatch_reserved') throw new Error('synthetic audit failure');
      audit(owner, client, policy, target, grant, outcome, at, operationId);
    };
    const refused = await s.service.execute({ ...context, operationKey: 'audit-failure-write-key' },
      { kind: 'add-item', listId: 'list-a', text: 'Another item' });
    assert.equal(refused.status, 'not_dispatched');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('revocation after adapter submission does not imply cancellation of an accepted operation', async () => {
  const s = setup();
  try {
    const grant = s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const write = s.adapter.personalWrite.bind(s.adapter);
    s.adapter.personalWrite = async (command) => {
      s.grants.revoke('owner', grant.id, now);
      return write(command);
    };
    assert.equal((await s.service.execute({ ...context, operationKey: 'revoked-after-submit-key' },
      { kind: 'add-item', listId: 'list-a', text: 'Item' })).status, 'accepted');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('revocation after a proven-unsent result does not permit a retry to dispatch', async () => {
  const s = setup();
  try {
    const grant = s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    let calls = 0;
    s.adapter.personalWrite = async () => {
      calls += 1;
      return { status: 'not_dispatched' };
    };
    const requestContext = { ...context, operationKey: 'proven-unsent-retry-key' };
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    assert.equal((await s.service.execute(requestContext, command)).status, 'not_dispatched');

    s.grants.revoke('owner', grant.id, now);
    const retry = await s.service.execute(requestContext, command);
    assert.equal(retry.status, 'not_dispatched');
    assert.equal(retry.replayed, true);
    assert.equal(calls, 1);
  } finally { s.journal.close(); }
});

test('post-dispatch audit and final-record failures remain unknown without resend', async () => {
  const auditCase = setup();
  try {
    auditCase.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const audit = auditCase.grants.audit.bind(auditCase.grants);
    auditCase.grants.audit = (owner, client, policy, target, grant, outcome, at, operationId) => {
      if (outcome === 'accepted') throw new Error('synthetic final audit failure');
      audit(owner, client, policy, target, grant, outcome, at, operationId);
    };
    const requestContext = { ...context, operationKey: 'final-audit-failure-key' };
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    assert.equal((await auditCase.service.execute(requestContext, command)).status, 'unknown');
    const replay = await auditCase.service.execute(requestContext, command);
    assert.equal(replay.status, 'unknown');
    assert.equal(replay.replayed, true);
    assert.equal(auditCase.adapter.writes.length, 1);
  } finally { auditCase.journal.close(); }

  const journalCase = setup();
  try {
    journalCase.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const end = journalCase.journal.end.bind(journalCase.journal);
    journalCase.journal.end = async () => { throw new Error('synthetic final journal failure'); };
    const requestContext = { ...context, operationKey: 'final-record-failure-key' };
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    assert.equal((await journalCase.service.execute(requestContext, command)).status, 'unknown');
    journalCase.journal.end = end;
    const replay = await journalCase.service.execute(requestContext, command);
    assert.equal(replay.status, 'unknown');
    assert.equal(replay.replayed, true);
    assert.equal(journalCase.adapter.writes.length, 1);
  } finally { journalCase.journal.close(); }
});

test('grant-backed unknown operations remain private and are not resent after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'standing-grant-restart-'));
  const path = join(directory, 'journal.sqlite');
  let journal = new SqliteJournal(path);
  const adapter = new FakeAlexa({
    lists: [{ listId: 'list-a', listName: 'Synthetic List' }],
    write: () => ({ status: 'unknown' }),
  });
  const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Private item' };
  const requestContext = { ...context, operationKey: 'grant-restart-operation-key' };
  try {
    let grants = journal.standingGrants(key);
    let service = new PersonalService(adapter, journal, key, () => now, ['echo-a'], journal.ownerReviews(key),
      'https://owner.example/admin/catalog', undefined, { grants } as PersonalOptions);
    grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    assert.equal((await service.execute(requestContext, command)).status, 'unknown');
    journal.close();

    journal = new SqliteJournal(path);
    journal.recoverOnStart();
    grants = journal.standingGrants(key);
    service = new PersonalService(adapter, journal, key, () => now, ['echo-a'], journal.ownerReviews(key),
      'https://owner.example/admin/catalog', undefined, { grants } as PersonalOptions);
    const replay = await service.execute(requestContext, command);
    assert.equal(replay.status, 'unknown');
    assert.equal(replay.replayed, true);
    assert.equal(adapter.writes.length, 1);
  } finally {
    journal.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('grant scope does not widen owner, connection, target, allowlist, write opt-in or validation', async () => {
  const s = setup({ lists: [
    { listId: 'list-a', listName: 'Synthetic List' },
    { listId: 'list-b', listName: 'Other List' },
  ] });
  try {
    const [reminder, timer] = await commands(s.service);
    assert.ok(reminder?.kind === 'create-reminder' && timer?.kind === 'create-timer');
    s.grants.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: [reminder.deviceId] }, now);
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);

    assert.equal((await s.service.execute({ ...context, client: 'wrong', operationKey: 'wrong-client-key' }, reminder)).status, 'owner_approval_required');
    assert.equal((await s.service.execute({ ...context, principal: 'wrong', operationKey: 'wrong-owner-key' }, reminder)).status, 'owner_approval_required');
    assert.equal((await s.service.execute({ ...context, operationKey: 'out-of-scope-list-key' },
      { kind: 'add-item', listId: 'list-b', text: 'Item' })).status, 'owner_approval_required');

    s.devices.push({ serialNumber: 'echo-new', deviceType: 'type-new', accountName: 'New Echo', online: true, deviceOwnerCustomerId: 'customer-new' });
    const newId = (await s.service.notificationDevices()).find((device) => device.name === 'New Echo')!.id;
    assert.equal((await s.service.execute({ ...context, operationKey: 'new-echo-key' },
      { kind: 'create-timer', deviceId: newId, durationSeconds: 60, label: '' })).status, 'owner_approval_required');
    assert.equal((await s.service.execute({ ...context, operationKey: 'invalid-timer-key' },
      { ...timer, durationSeconds: 0 })).status, 'rejected');
    s.setCatalog(parseCatalog('{"version":1,"devices":{"echo-a":{"category":"other","personalNotifications":false}}}'));
    assert.equal((await s.service.execute({ ...context, operationKey: 'disabled-catalog-key' }, timer)).status, 'rejected');
  } finally { s.journal.close(); }

  const off = setup({}, false);
  try {
    off.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    assert.equal((await off.service.execute({ ...context, operationKey: 'writes-disabled-key' },
      { kind: 'add-item', listId: 'list-a', text: 'Item' })).reason, 'writes_disabled');
  } finally { off.journal.close(); }
});

test('standing grants cannot bypass MCP mutate scope and a correctly scoped MCP client can use its list grant', async () => {
  const s = await startAuthServer({ grantKey: key, adapter: new FakeAlexa({ lists: [{ listId: 'list-a', listName: 'List' }] }),
    personal: (adapter, journal) => new PersonalService(adapter, journal, key, undefined, [], journal.ownerReviews(key),
      'https://owner.example/admin/catalog', undefined, { grants: journal.standingGrants(key) } as PersonalOptions) });
  const readClient = new Client({ name: 'synthetic-read', version: 'test' });
  const mutateClient = new Client({ name: 'synthetic-mutate', version: 'test' });
  try {
    const readFlow = await fullFlow(s, 'read');
    const readToken = await exchange(s, readFlow);
    s.grants!.replaceListGrant(OWNER, readFlow.clientId, { mode: 'selected', targets: ['list-a'] }, now);
    await readClient.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${readToken.body.access_token}` } } }));
    assert.equal((await readClient.callTool({ name: 'add_list_item', arguments: { listId: 'list-a', text: 'Item', operationKey: 'scope-grant-read-key' } })).isError, true);
    assert.equal(s.adapter.writes.length, 0);

    const mutateFlow = await fullFlow(s, 'read mutate');
    const mutateToken = await exchange(s, mutateFlow);
    s.grants!.replaceListGrant(OWNER, mutateFlow.clientId, { mode: 'selected', targets: ['list-a'] }, now);
    await mutateClient.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${mutateToken.body.access_token}` } } }));
    const tools = await mutateClient.listTools();
    const descriptions = new Map(tools.tools.map((tool) => [tool.name, tool.description ?? '']));
    const reminderTool = tools.tools.find((tool) => tool.name === 'create_reminder');
    assert.ok(reminderTool);
    assert.match(JSON.stringify(reminderTool.inputSchema), /"repeat"/);
    assert.match(JSON.stringify(reminderTool.inputSchema), /"intent"/);
    assert.doesNotMatch(JSON.stringify(reminderTool.inputSchema), /"home"|"presence"/);
    assert.match(reminderTool.description ?? '', /presence is client-delegated/i);
    assert.match(reminderTool.description ?? '', /proactive repeating copies are skipped/i);
    assert.match(reminderTool.description ?? '', /direct repeating requests are rejected without approval or dispatch/i);
    for (const name of ['create_reminder', 'create_timer', 'add_list_item']) {
      assert.match(descriptions.get(name) ?? '', /owner-approved standing grant/i);
      assert.match(descriptions.get(name) ?? '', /accepted is not verified/i);
      assert.match(descriptions.get(name) ?? '', /does not satisfy confirmation the client or Alexa may still require/i);
    }
    assert.doesNotMatch(descriptions.get('create_list') ?? '', /standing grant/i);
    const allowed = await mutateClient.callTool({ name: 'add_list_item', arguments: { listId: 'list-a', text: 'Item', operationKey: 'scope-grant-write-key' } });
    const serialized = JSON.parse(JSON.stringify(allowed)) as { content?: Array<{ text?: string }> };
    const body = JSON.parse(serialized.content?.[0]?.text ?? '{}') as { status?: string };
    assert.equal(body.status, 'accepted');
    assert.equal(s.adapter.writes.length, 1);
  } finally { await readClient.close(); await mutateClient.close(); await s.stop(); }
});

test('owner grant administration and eligible writes work through authenticated local MCP only', async () => {
  const key = Buffer.alloc(32, 31);
  const catalogJournal = new SqliteJournal(':memory:');
  const adminCatalog = new CatalogService(new CatalogStore(parseCatalog('{"version":1,"devices":{}}')), catalogJournal, undefined);
  const adapter = new FakeAlexa({
    echo: { devices: [{
      serialNumber: 'echo-a', deviceType: 'type-a', accountName: 'Synthetic Echo', online: true,
      deviceOwnerCustomerId: 'customer-a',
    }] },
    lists: [{ listId: 'list-a', listName: 'Synthetic List' }],
  });
  const s = await startAuthServer({
    grantKey: key, adminCatalog, adapter,
    personal: (port, journal) => new PersonalService(port, journal, key, undefined, ['echo-a'],
      journal.ownerReviews(key), 'https://owner.example/admin/catalog', undefined,
      { grants: journal.standingGrants(key) } as PersonalOptions),
  });
  const client = new Client({ name: 'synthetic-standing-grant-client', version: 'test' });
  try {
    const clientFlow = await fullFlow(s, 'read mutate');
    const token = await exchange(s, clientFlow);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token.body.access_token}` } },
    }));
    await client.listTools();

    const adminToken = await exchange(s, await fullFlow(s, 'admin'));
    const adminHeaders = {
      authorization: `Bearer ${adminToken.body.access_token}`,
      origin: s.base,
      'content-type': 'application/json',
    };
    const scopeResponse = await fetch(`${s.base}/admin/api/personal-grants/scope`, { headers: adminHeaders });
    assert.equal(scopeResponse.status, 200);
    const scope = await scopeResponse.json() as { reminders: Array<{ id: string }>; lists: Array<{ id: string }> };
    const deviceId = scope.reminders[0]!.id;
    const listId = scope.lists[0]!.id;
    const listedDevices = await client.callTool({ name: 'list_notification_devices', arguments: {} });
    const listedBody = JSON.parse(JSON.stringify(listedDevices)) as { content?: Array<{ text?: string }> };
    const listed = JSON.parse(listedBody.content?.[0]?.text ?? '{}') as { devices?: Array<{ id: string }> };
    assert.ok(listed.devices?.some((device) => device.id === deviceId));
    const ownerPost = (path: string, body: unknown) => fetch(`${s.base}/admin/api/personal-grants${path}`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify(body),
    });
    const activate = async (policy: 'echo-notifications' | 'list-items', target: string, recurring = false) => {
      const preview = await ownerPost('/preview', {
        client: clientFlow.clientId, policy, mode: 'selected', targets: [target], ...(policy === 'echo-notifications' ? { recurring } : {}),
      });
      assert.equal(preview.status, 200);
      const draft = await preview.json() as { id: string };
      const activated = await ownerPost('/activate', { draftId: draft.id, confirmed: true });
      assert.equal(activated.status, 200);
      return await activated.json() as { id: string };
    };
    const echoGrant = await activate('echo-notifications', deviceId);
    const listGrant = await activate('list-items', listId);
    const active = await (await fetch(`${s.base}/admin/api/personal-grants`, { headers: adminHeaders })).json() as {
      grants: Array<{ id: string }>;
    };
    assert.equal(active.grants.length, 2);

    const resultBody = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const content = JSON.parse(JSON.stringify(result)) as { content?: Array<{ text?: string }> };
      return { result, body: JSON.parse(content.content?.[0]?.text ?? '{}') as {
        status?: string; reason?: string;
      } };
    };
    const when = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    assert.equal((await resultBody('create_reminder', {
      deviceId, when, timeZone: 'UTC', label: 'Synthetic MCP reminder', operationKey: 'mcp-allowed-reminder-key',
    })).body.status, 'accepted');
    assert.equal((await resultBody('create_timer', {
      deviceId, durationSeconds: 60, label: '', operationKey: 'mcp-allowed-timer-key',
    })).body.status, 'accepted');
    assert.equal((await resultBody('add_list_item', {
      listId, text: 'Synthetic MCP item', operationKey: 'mcp-allowed-list-item-key',
    })).body.status, 'accepted');
    assert.equal(adapter.writes.length, 3);

    assert.equal((await ownerPost('/policy', {
      client: clientFlow.clientId, target: deviceId, task: 'create-reminder', override: 'ask',
    })).status, 200);
    const asked = await resultBody('create_reminder', {
      deviceId, when, timeZone: 'UTC', label: 'Synthetic direct fallback', operationKey: 'mcp-direct-fallback-key',
    });
    assert.equal(asked.body.status, 'owner_approval_required');
    assert.equal((await resultBody('get_personal_approval_status', {
      operationKey: 'mcp-direct-fallback-key',
    })).body.status, 'pending');
    assert.equal(adapter.writes.length, 3);

    assert.equal((await ownerPost('/policy', { target: deviceId, masterDisabled: true })).status, 200);
    const disabled = await resultBody('create_timer', {
      deviceId, durationSeconds: 60, label: '', operationKey: 'mcp-master-disabled-key',
    });
    assert.equal(disabled.body.reason, 'master_disabled');
    assert.equal(adapter.writes.length, 3);
    assert.equal((await ownerPost('/policy', { target: deviceId, masterDisabled: false })).status, 200);

    assert.equal((await ownerPost('/revoke', { id: echoGrant.id, confirmed: true })).status, 200);
    const revokedEcho = await resultBody('create_timer', {
      deviceId, durationSeconds: 60, label: '', operationKey: 'mcp-revoked-echo-fallback-key',
    });
    assert.equal(revokedEcho.body.status, 'owner_approval_required');
    assert.equal((await ownerPost('/revoke', { id: listGrant.id, confirmed: true })).status, 200);
    const revokedList = await resultBody('add_list_item', {
      listId, text: 'No standing authority', operationKey: 'mcp-revoked-list-fallback-key',
    });
    assert.equal(revokedList.body.status, 'owner_approval_required');
    assert.equal(adapter.writes.length, 3);
  } finally {
    await client.close();
    await s.stop();
    catalogJournal.close();
  }
});

test('upstream throttling under a grant remains uncertain and never causes an automatic resend', async () => {
  const s = setup({ write: () => ({ status: 'rate_limited', retryAfterMs: 60_000 }) });
  try {
    s.grants.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-a'] }, now);
    const command: PersonalCommand = { kind: 'add-item', listId: 'list-a', text: 'Item' };
    assert.equal((await s.service.execute({ ...context, operationKey: 'throttled-list-key' }, command)).status, 'unknown');
    assert.equal((await s.service.execute({ ...context, operationKey: 'throttled-list-key' }, command)).replayed, true);
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

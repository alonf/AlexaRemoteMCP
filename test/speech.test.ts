import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import './support/no-network.js';
import { ApprovalSigner } from '../src/approval.js';
import { parseCatalog } from '../src/catalog.js';
import { SpeechService, type SpeakPolicy } from '../src/speech-service.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { personalDeviceId } from '../src/personal-service.js';
import type { WriteResponse } from '../src/write-outcome.js';
import { FakeAlexa } from './support/fake-alexa.js';
import { UrgentVolume } from '../src/urgent-volume.js';

const echo = {
  devices: [
    { accountName: 'Kitchen Echo', serialNumber: 'SER-KITCHEN-1', online: true },
    { accountName: 'Bedroom Echo', serialNumber: 'SER-BED-2', online: false },
    { accountName: 'Hall Echo', serialNumber: 'SER-HALL-3', online: true },
  ],
};

function start(policy: SpeakPolicy, write?: () => WriteResponse, urgent: { urgentReasons?: string[]; urgentLimit?: number } = {}) {
  const adapter = new FakeAlexa({ echo, ...(write ? { write } : {}) } as never);
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  const journal = new SqliteJournal(':memory:');
  const service = new SpeechService(adapter, journal, { policy, targets: ['Kitchen Echo', 'Bedroom Echo'], sharedLimit: 20, ...urgent }, new ApprovalSigner(Buffer.alloc(32, 7)), () => clock.at);
  const ctx = { principal: 'owner', client: 'chatgpt' };
  const say = (text: unknown, devices: string[], mode: 'speak' | 'announce' = 'speak', confirmation?: { approvalId?: string; confirmed?: boolean }, reason?: string) =>
    service.say(ctx, { text, mode, devices, ...(reason ? { reason } : {}) }, { canElicit: false, ...(confirmation ? { confirmation } : {}) });
  return { adapter, clock, service, journal, say };
}

test('speakers lists only allowed devices, without serial numbers', async () => {
  const s = start('allow');
  const speakers = await s.service.speakers();
  assert.deepEqual(speakers, [{ name: 'Kitchen Echo', online: true }, { name: 'Bedroom Echo', online: false }]);
  assert.doesNotMatch(JSON.stringify(speakers), /SER-/);
  assert.deepEqual(await start('off').service.speakers(), []);
});

test('unknown and disallowed targets are refused identically', async () => {
  const s = start('allow');
  const missing = await s.say('hello', ['Nowhere Echo']);
  const forbidden = await s.say('hello', ['Hall Echo']);
  assert.deepEqual(missing, { status: 'rejected', reason: 'target_not_allowed' });
  assert.deepEqual(forbidden, missing);
  assert.equal(s.adapter.writes.length, 0);
});

test('speech and volume permissions are independent, connection-bound and rechecked at dispatch', async () => {
  const adapter = new FakeAlexa({ echo, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const context = { principal: 'owner', client: 'client-a' };
  const service = new SpeechService(adapter, journal, {
    policy: 'approve', targets: ['Kitchen Echo'], sharedLimit: 20,
    clientPermission: (ctx, target, action) => grants.speechPermission(ctx.principal, ctx.client, target.serial, action).mode,
  }, new ApprovalSigner(Buffer.alloc(32, 7)));
  try {
    grants.setSpeechPermission('owner', 'client-a', 'SER-KITCHEN-1', 'announce', 'allow', 0, new Date());
    assert.equal((await service.say(context, { text: 'Hello', mode: 'announce', devices: ['Kitchen Echo'] })).status, 'accepted');
    assert.equal((await service.say({ ...context, client: 'client-b' }, {
      text: 'Hello', mode: 'announce', devices: ['Kitchen Echo'],
    })).status, 'confirmation_required');
    assert.equal((await service.setVolume(context, { device: 'Kitchen Echo', level: 20 })).status, 'confirmation_required');
    grants.setSpeechPermission('owner', 'client-a', 'SER-KITCHEN-1', 'volume', 'off', 0, new Date());
    assert.equal((await service.setVolume(context, { device: 'Kitchen Echo', level: 20 })).reason, 'target_not_allowed');
    const originalOpen = journal.open.bind(journal);
    journal.open = async (...args) => {
      const opened = await originalOpen(...args);
      grants.setSpeechPermission('owner', 'client-a', 'SER-KITCHEN-1', 'announce', 'off', 1, new Date());
      return opened;
    };
    assert.equal((await service.say(context, { text: 'Later', mode: 'announce', devices: ['Kitchen Echo'] })).reason, 'target_not_allowed');
    assert.equal(adapter.writes.filter((call) => call.method === 'speak').length, 1);
  } finally { journal.close(); }
});

test('volume serials cannot be redirected by a different Echo name', async () => {
  const adapter = new FakeAlexa({ echo: { devices: [
    { accountName: 'SER-TARGET', serialNumber: 'SER-OTHER', online: true },
    { accountName: 'Target', serialNumber: 'SER-TARGET', online: true },
  ] }, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  try {
    const service = new SpeechService(adapter, journal, { policy: 'allow', targets: ['*'] }, undefined);
    assert.equal((await service.setVolume({ principal: 'owner', client: 'client' }, { device: 'SER-TARGET', level: 20 })).status, 'accepted');
    assert.equal(adapter.writes[0]?.args[0], 'SER-TARGET');
  } finally { journal.close(); }
});

test('a group cannot bypass member restrictions or add members after approval', async () => {
  const devices = [
    { accountName: 'Kitchen', serialNumber: 'kitchen', online: true, clusterMembers: [] as string[] },
    { accountName: 'Office', serialNumber: 'office', online: true, clusterMembers: [] as string[] },
    { accountName: 'Everywhere', serialNumber: 'group', online: true, deviceFamily: 'WHA', clusterMembers: ['kitchen'] },
  ];
  const adapter = new FakeAlexa({ echo: { devices }, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const context = { principal: 'owner', client: 'client' };
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: ['*'], sharedLimit: 20,
    clientPermission: (ctx, target, action) => grants.speechPermission(ctx.principal, ctx.client, target.serial, action).mode,
  }, undefined);
  try {
    grants.setSpeechPermission('owner', 'client', 'kitchen', 'announce', 'off', 0, new Date());
    assert.equal((await service.say(context, { text: 'Hello', mode: 'announce', devices: ['Everywhere'] })).reason, 'target_not_allowed');
    grants.setSpeechPermission('owner', 'client', 'kitchen', 'announce', 'inherit', 1, new Date());
    const original = adapter.echoDevices.bind(adapter);
    let reads = 0;
    adapter.echoDevices = async () => {
      if (++reads === 2) devices[2]!.clusterMembers.push('office');
      return original();
    };
    assert.equal((await service.say(context, { text: 'Hello', mode: 'announce', devices: ['Everywhere'] })).reason, 'target_not_allowed');
    assert.equal(adapter.writes.length, 0);
  } finally { journal.close(); }
});

test('ordinary group approval is bound to the speakers in the group', async () => {
  const devices = [
    { accountName: 'Kitchen', serialNumber: 'kitchen', online: true, clusterMembers: [] as string[] },
    { accountName: 'Office', serialNumber: 'office', online: true, clusterMembers: [] as string[] },
    { accountName: 'Everywhere', serialNumber: 'group', online: true, deviceFamily: 'WHA', clusterMembers: ['kitchen'] },
  ];
  const adapter = new FakeAlexa({ echo: { devices } });
  const journal = new SqliteJournal(':memory:');
  const service = new SpeechService(adapter, journal, { policy: 'approve', targets: ['*'] }, new ApprovalSigner(Buffer.alloc(32, 7)));
  const context = { principal: 'owner', client: 'client' };
  const request = { text: 'Hello', mode: 'announce' as const, devices: ['Everywhere'] };
  try {
    const first = await service.say(context, request);
    assert.equal(first.status, 'confirmation_required');
    assert.match(first.question ?? '', /Kitchen/);
    devices[2]!.clusterMembers.push('office');
    const changed = await service.say(context, request, {
      canElicit: false, confirmation: { approvalId: first.approvalId, confirmed: true },
    });
    assert.equal(changed.reason, 'approval_invalid');
    assert.equal(adapter.writes.length, 0);
  } finally { journal.close(); }
});

test('group volume respects member permissions and rechecks membership before writing', async () => {
  const devices = [
    { accountName: 'Kitchen', serialNumber: 'kitchen', online: true, clusterMembers: [] as string[] },
    { accountName: 'Office', serialNumber: 'office', online: true, clusterMembers: [] as string[] },
    { accountName: 'Everywhere', serialNumber: 'group', online: true, deviceFamily: 'WHA', clusterMembers: ['kitchen'] },
  ];
  const adapter = new FakeAlexa({ echo: { devices } });
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const context = { principal: 'owner', client: 'client' };
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: ['*'],
    clientPermission: (ctx, target, action) => grants.speechPermission(ctx.principal, ctx.client, target.serial, action).mode,
  }, undefined);
  try {
    grants.setSpeechPermission('owner', 'client', 'kitchen', 'volume', 'off', 0, new Date());
    assert.equal((await service.setVolume(context, { device: 'Everywhere', level: 20 })).reason, 'target_not_allowed');
    const group = (await service.permissionInventory()).find((target) => target.serial === 'group')!;
    assert.match(service.permissionStatus(context, group, 'volume').reason, /Kitchen/);
    grants.setSpeechPermission('owner', 'client', 'kitchen', 'volume', 'inherit', 1, new Date());
    const original = adapter.echoDevices.bind(adapter);
    let reads = 0;
    adapter.echoDevices = async () => {
      if (++reads === 2) devices[2]!.clusterMembers.push('office');
      return original();
    };
    assert.equal((await service.setVolume(context, { device: 'Everywhere', level: 20 })).status, 'not_dispatched');
    assert.equal(adapter.writes.length, 0);
  } finally { journal.close(); }
});

test('urgent bypass permission can require approval without changing inherited emergency behavior', async () => {
  const adapter = new FakeAlexa({ echo, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const service = new SpeechService(adapter, journal, { policy: 'approve', targets: ['Kitchen Echo'], urgentReasons: ['emergency'],
    clientPermission: (ctx, target, action) => grants.speechPermission(ctx.principal, ctx.client, target.serial, action).mode,
  }, new ApprovalSigner(Buffer.alloc(32, 7)));
  const request = { text: 'Attention', mode: 'speak' as const, devices: ['Kitchen Echo'], reason: 'emergency' };
  try {
    assert.equal((await service.say({ principal: 'owner', client: 'inherited' }, request)).status, 'accepted');
    grants.setSpeechPermission('owner', 'client', 'SER-KITCHEN-1', 'urgent', 'ask', 0, new Date());
    assert.equal((await service.say({ principal: 'owner', client: 'client' }, request)).status, 'confirmation_required');
    grants.setSpeechPermission('owner', 'client', 'SER-KITCHEN-1', 'announce', 'off', 0, new Date());
    const target = (await service.permissionInventory())[0]!;
    assert.equal(service.permissionStatus({ principal: 'owner', client: 'client' }, target, 'urgent').status, 'Off');
    assert.equal((await service.say({ principal: 'owner', client: 'client' }, request)).reason, 'target_not_allowed');
    assert.equal(adapter.writes.filter((call) => call.method === 'speak').length, 1);
  } finally { journal.close(); }
});

test('configured urgent group announcements retain their existing direct-target behavior', async () => {
  const devices = [
    { accountName: 'Offline Kitchen', serialNumber: 'kitchen', online: false, clusterMembers: [] },
    { accountName: 'Everywhere', serialNumber: 'group', online: true, deviceFamily: 'WHA', clusterMembers: ['kitchen'] },
  ];
  const adapter = new FakeAlexa({ echo: { devices }, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    group: { category: 'other', speaker: { announce: true, urgent: true } },
  } }));
  const service = new SpeechService(adapter, journal, { policy: 'approve', targets: [], urgentReasons: ['emergency'],
    catalog: () => catalog }, new ApprovalSigner(Buffer.alloc(32, 7)));
  const context = { principal: 'owner', client: 'client' };
  try {
    const group = (await service.permissionInventory()).find((target) => target.serial === 'group')!;
    assert.equal(service.permissionStatus(context, group, 'urgent').status, 'Allowed');
    assert.equal((await service.say(context, { text: 'Attention', mode: 'announce', devices: ['Everywhere'], reason: 'emergency' })).status, 'accepted');
    assert.equal((await service.say(context, { text: 'Ordinary', mode: 'announce', devices: ['Everywhere'] })).reason, 'device_offline');
    assert.equal(adapter.writes.filter((call) => call.method === 'speak').length, 1);
  } finally { journal.close(); }
});

test('globally disabled Echoes cannot speak or receive volume commands even when speaker flags allow them', async () => {
  const adapter = new FakeAlexa({ echo, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-KITCHEN-1': { category: 'other', disabled: true, speaker: { announce: true, volume: true, urgent: true } },
  } }));
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: ['*'], catalog: () => catalog }, undefined);
  try {
    assert.deepEqual(await service.speakers(), []);
    assert.equal((await service.say({ principal: 'owner', client: 'client' }, {
      text: 'Hello', mode: 'announce', devices: ['Kitchen Echo'],
    })).reason, 'target_not_allowed');
    assert.equal((await service.setVolume({ principal: 'owner', client: 'client' }, {
      device: 'Kitchen Echo', level: 50,
    })).reason, 'target_not_allowed');
    assert.equal(adapter.writes.length, 0);
  } finally { journal.close(); }
});

test('Master Disabled blocks speak and announce before approval or urgent volume preparation', async () => {
  const adapter = new FakeAlexa({
    echo: { devices: [{ ...echo.devices[0], deviceType: 'type-kitchen' }] },
    media: { 'SER-KITCHEN-1': { volume: 10 } },
    write: () => ({ status: 'response_received', body: '' }),
  });
  const journal = new SqliteJournal(':memory:');
  const key = Buffer.alloc(32, 31);
  const grants = journal.standingGrants(key);
  grants.setMasterDisabled('owner', personalDeviceId(key, 'SER-KITCHEN-1', 'type-kitchen'), true, new Date());
  let volumePreparations = 0;
  const urgentVolume = {
    prepare: async () => { volumePreparations += 1; return undefined; },
    beginSpeech: () => [],
    cancelUnsentSpeech: () => {},
    finishSpeech: () => {},
  } as unknown as UrgentVolume;
  const service = new SpeechService(adapter, journal, {
    policy: 'approve', targets: ['Kitchen Echo'], urgentReasons: ['emergency'],
    masterDisabled: (principal: string, target: { serial: string; deviceType?: string }) =>
      !target.deviceType || grants.masterDisabled(principal, personalDeviceId(key, target.serial, target.deviceType)),
  }, undefined, undefined, urgentVolume);
  try {
    for (const mode of ['speak', 'announce'] as const) {
      const reply = await service.say({ principal: 'owner', client: 'client' }, {
        text: 'Attention', mode, devices: ['Kitchen Echo'], reason: 'emergency',
      });
      assert.deepEqual(reply, { status: 'rejected', reason: 'master_disabled' });
    }
    assert.deepEqual(await service.setVolume({ principal: 'owner', client: 'client' }, {
      device: 'Kitchen Echo', level: 50,
    }), { status: 'rejected', reason: 'master_disabled' });
    assert.equal(volumePreparations, 0);
    assert.equal(adapter.writes.length, 0);
  } finally { journal.close(); }
});

test('urgent group speech stays all-or-nothing and restores prior boosts when another Echo is disabled', async () => {
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  const echoes = { devices: [
    { accountName: 'Kitchen Echo', serialNumber: 'SER-A', deviceType: 'type-a', online: true },
    { accountName: 'Office Echo', serialNumber: 'SER-B', deviceType: 'type-b', online: true },
  ] };
  const media: Record<string, unknown> = { 'SER-A': { volume: 10 }, 'SER-B': { volume: 10 } };
  const disabled = new Set<string>();
  const adapter = new FakeAlexa({
    echo: echoes,
    media,
    write: (call) => {
      if (call.method === 'setVolume') {
        media[String(call.args[0])] = { volume: call.args[1] };
        if (call.args[0] === 'SER-A' && call.args[1] === 70) disabled.add('SER-A');
      }
      return { status: 'response_received', body: '' };
    },
  });
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-A': { category: 'other', speaker: { announce: true, urgent: true, volume: true, urgentBoost: true } },
    'SER-B': { category: 'other', speaker: { announce: true, urgent: true, volume: true, urgentBoost: true } },
  } }));
  const journal = new SqliteJournal(':memory:');
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
  const service = new SpeechService(adapter, journal, {
    policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog,
    masterDisabled: (_principal, target) => disabled.has(target.serial),
  }, undefined, () => clock.at, manager);
  try {
    const reply = await service.say({ principal: 'owner', client: 'client' }, {
      text: 'Attention', mode: 'announce', devices: ['Kitchen Echo', 'Office Echo'], reason: 'emergency',
    });
    assert.equal(reply.status, 'rejected');
    assert.equal(reply.reason, 'master_disabled');
    assert.deepEqual(adapter.writes.filter((call) => call.method === 'setVolume').map((call) => call.args), [['SER-A', 70]]);
    assert.equal(adapter.writes.some((call) => call.method === 'speak'), false);

    const recovery = journal.volumeRecovery.list()[0];
    assert.ok(recovery);
    clock.at = new Date(clock.at.getTime() + 3000);
    await manager.reconcile(recovery.id);
    assert.deepEqual(adapter.writes.filter((call) => call.method === 'setVolume').map((call) => call.args), [
      ['SER-A', 70], ['SER-A', 10],
    ]);
    assert.equal(journal.volumeRecovery.get(recovery.id)?.phase, 'restored');
  } finally { manager.close(); journal.close(); }
});

test('markup, empty and over-long text are refused; offline devices too', async () => {
  const s = start('allow');
  for (const bad of ['<speak>hi</speak>', '   ', 'x'.repeat(251), 42]) {
    assert.deepEqual(await s.say(bad, ['Kitchen Echo']), { status: 'rejected', reason: 'invalid_text' });
  }
  assert.deepEqual(await s.say('hi', ['Bedroom Echo']), { status: 'rejected', reason: 'device_offline' });
  assert.equal(s.adapter.writes.length, 0);
});

test('with policy off nothing is spoken', async () => {
  const s = start('off');
  assert.deepEqual(await s.say('hi', ['Kitchen Echo']), { status: 'rejected', reason: 'speech_off' });
});

test('allow speaks once and reports accepted, with a record free of text and names', async () => {
  const s = start('allow', () => ({ status: 'response_received', body: '' }));
  const reply = await s.say('secret phrase', ['Kitchen Echo']);
  assert.equal(reply.status, 'accepted');
  assert.deepEqual(s.adapter.writes.map((w) => w.method), ['speak']);
  const rows = JSON.stringify((s.journal as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db.prepare('SELECT * FROM operations').all());
  assert.doesNotMatch(rows, /secret phrase|Kitchen|SER-KITCHEN/);
});

test('an upstream refusal is a failure, a missing response is unknown', async () => {
  const refused = start('allow', () => ({ status: 'response_received', body: { errors: [{}] } }));
  assert.equal((await refused.say('hi', ['Kitchen Echo'])).status, 'failed');
  const unknown = start('allow', () => ({ status: 'unknown' }));
  assert.equal((await unknown.say('hi', ['Kitchen Echo'])).status, 'unknown');
});

test('approve asks first; approval is bound to the text and works once', async () => {
  const s = start('approve', () => ({ status: 'response_received', body: '' }));
  const ask = await s.say('hello there', ['Kitchen Echo']);
  assert.equal(ask.status, 'confirmation_required');
  assert.match(ask.question ?? '', /say "hello there" on Kitchen Echo/i);
  assert.equal(s.adapter.writes.length, 0);

  s.clock.at = new Date(s.clock.at.getTime() + 5000);
  assert.deepEqual(await s.say('different text', ['Kitchen Echo'], 'speak', { approvalId: ask.approvalId as string, confirmed: true }), { status: 'rejected', reason: 'approval_invalid' });
  assert.equal(s.adapter.writes.length, 0);

  const second = await s.say('hello there', ['Kitchen Echo']);
  s.clock.at = new Date(s.clock.at.getTime() + 5000);
  const done = await s.say('hello there', ['Kitchen Echo'], 'speak', { approvalId: second.approvalId as string, confirmed: true });
  assert.equal(done.status, 'accepted');
  assert.deepEqual(await s.say('hello there', ['Kitchen Echo'], 'speak', { approvalId: second.approvalId as string, confirmed: true }), { status: 'rejected', reason: 'approval_invalid' });
  assert.equal(s.adapter.writes.length, 1);
});

test('the sixth text within ten minutes is refused, and the window reopens', async () => {
  const s = start('allow', () => ({ status: 'response_received', body: '' }));
  for (let i = 0; i < 5; i += 1) assert.equal((await s.say(`hi ${i}`, ['Kitchen Echo'])).status, 'accepted');
  assert.deepEqual(await s.say('hi 6', ['Kitchen Echo']), { status: 'rejected', reason: 'rate_limited' });
  s.clock.at = new Date(s.clock.at.getTime() + 11 * 60_000);
  assert.equal((await s.say('hi 7', ['Kitchen Echo'])).status, 'accepted');
});

test('the shared limit includes urgent and ordinary speech and survives reopening the journal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'speech-throttle-'));
  const path = join(dir, 'journal.sqlite');
  const adapter = new FakeAlexa({ echo, write: ok });
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  const settings = { policy: 'allow' as const, targets: ['Kitchen Echo'], urgentReasons: ['emergency'] };
  const ctx = { principal: 'owner', client: 'test' };
  const request = { text: 'hello', mode: 'speak' as const, devices: ['Kitchen Echo'] };
  let journal = new SqliteJournal(path);
  try {
    let service = new SpeechService(adapter, journal, settings, undefined, () => clock.at);
    assert.equal((await service.say(ctx, request)).status, 'accepted');
    assert.equal((await service.say(ctx, { ...request, reason: 'emergency' })).status, 'accepted');
    journal.close();
    journal = new SqliteJournal(path);
    service = new SpeechService(adapter, journal, settings, undefined, () => clock.at);
    assert.deepEqual(await service.say(ctx, request), { status: 'rejected', reason: 'rate_limited' });
    assert.equal(adapter.writes.length, 2);
    clock.at = new Date(clock.at.getTime() + 10 * 60_000);
    assert.equal((await service.say(ctx, request)).status, 'accepted');
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a 429 persists a cooldown and rejects urgent speech before volume preparation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'speech-cooldown-'));
  const path = join(dir, 'journal.sqlite');
  const adapter = new FakeAlexa({ echo, write: () => ({ status: 'rate_limited' }) });
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  const settings = { policy: 'allow' as const, targets: ['Kitchen Echo'], urgentReasons: ['emergency'] };
  const ctx = { principal: 'owner', client: 'test' };
  const request = { text: 'hello', mode: 'speak' as const, devices: ['Kitchen Echo'] };
  let journal = new SqliteJournal(path);
  try {
    let service = new SpeechService(adapter, journal, settings, undefined, () => clock.at);
    assert.equal((await service.say(ctx, request)).status, 'not_dispatched');
    journal.close();
    journal = new SqliteJournal(path);
    const manager = { prepare: async () => { throw new Error('must not prepare a boost'); } } as unknown as UrgentVolume;
    service = new SpeechService(adapter, journal, settings, undefined, () => clock.at, manager);
    clock.at = new Date(clock.at.getTime() + 30_000);
    assert.deepEqual(await service.say(ctx, { ...request, reason: 'emergency' }), { status: 'rejected', reason: 'rate_limited' });
    assert.equal(adapter.writes.length, 1);
    clock.at = new Date(clock.at.getTime() + 30_000);
    service = new SpeechService(adapter, journal, settings, undefined, () => clock.at);
    assert.equal((await service.say(ctx, request)).status, 'not_dispatched');
    assert.equal(adapter.writes.length, 2);
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a 429 Retry-After controls the persisted cooldown instead of the fallback', async () => {
  const adapter = new FakeAlexa({ echo, write: () => ({ status: 'rate_limited', retryAfterMs: 20 * 60_000 }) });
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  const journal = new SqliteJournal(':memory:');
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: ['Kitchen Echo'] }, undefined, () => clock.at);
  const ctx = { principal: 'owner', client: 'test' };
  const request = { text: 'hello', mode: 'speak' as const, devices: ['Kitchen Echo'] };
  try {
    assert.equal((await service.say(ctx, request)).status, 'not_dispatched');
    clock.at = new Date(clock.at.getTime() + 16 * 60_000);
    assert.deepEqual(await service.say(ctx, request), { status: 'rejected', reason: 'rate_limited' });
    clock.at = new Date(clock.at.getTime() + 4 * 60_000);
    assert.equal((await service.say(ctx, request)).status, 'not_dispatched');
    assert.equal(adapter.writes.length, 2);
  } finally { journal.close(); }
});

test('a throttle persistence failure refuses speech before preparing volume', async () => {
  const adapter = new FakeAlexa({ echo, write: ok });
  const journal = new SqliteJournal(':memory:');
  const manager = { prepare: async () => { throw new Error('must not prepare a boost'); } } as unknown as UrgentVolume;
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: ['Kitchen Echo'], urgentReasons: ['emergency'] }, undefined, undefined, manager);
  journal.speechThrottle.reserve = () => { throw new Error('unavailable'); };
  try {
    const result = await service.say({ principal: 'owner', client: 'test' }, { text: 'hello', mode: 'speak', devices: ['Kitchen Echo'], reason: 'emergency' });
    assert.equal(result.status, 'not_dispatched');
    assert.equal(adapter.writes.length, 0);
  } finally { journal.close(); }
});

const ok = () => ({ status: 'response_received', body: '' }) as WriteResponse;

test('a listed urgent reason skips approval, rings the doorbell and records no text', async () => {
  const s = start('approve', ok, { urgentReasons: ['emergency', 'family'] });
  const rung: string[] = [];
  s.service.onUrgent = (reason) => rung.push(reason);
  const reply = await s.say('urgent secret text', ['Kitchen Echo'], 'speak', undefined, 'Emergency');
  assert.equal(reply.status, 'accepted');
  assert.deepEqual(rung, ['emergency']);
  const rows = JSON.stringify((s.journal as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db.prepare('SELECT * FROM operations').all());
  assert.match(rows, /speech-urgent:emergency/);
  assert.doesNotMatch(rows, /urgent secret text|Kitchen|SER-KITCHEN/);
});

test('an unlisted reason or an empty list still asks for approval', async () => {
  const listed = start('approve', ok, { urgentReasons: ['emergency'] });
  assert.equal((await listed.say('hi', ['Kitchen Echo'], 'speak', undefined, 'because')).status, 'confirmation_required');
  const none = start('approve', ok);
  assert.equal((await none.say('hi', ['Kitchen Echo'], 'speak', undefined, 'emergency')).status, 'confirmation_required');
  assert.equal(listed.adapter.writes.length + none.adapter.writes.length, 0);
});

test('urgent calls still obey target, text and offline checks', async () => {
  const s = start('approve', ok, { urgentReasons: ['emergency'] });
  assert.deepEqual(await s.say('hi', ['Hall Echo'], 'speak', undefined, 'emergency'), { status: 'rejected', reason: 'target_not_allowed' });
  assert.deepEqual(await s.say('<b>', ['Kitchen Echo'], 'speak', undefined, 'emergency'), { status: 'rejected', reason: 'invalid_text' });
  assert.deepEqual(await s.say('hi', ['Bedroom Echo'], 'speak', undefined, 'emergency'), { status: 'rejected', reason: 'device_offline' });
  assert.equal(s.adapter.writes.length, 0);
});

test('the urgent limit is separate and never falls back to speaking', async () => {
  const s = start('allow', ok, { urgentReasons: ['emergency'], urgentLimit: 2 });
  assert.equal((await s.say('a', ['Kitchen Echo'], 'speak', undefined, 'emergency')).status, 'accepted');
  assert.equal((await s.say('b', ['Kitchen Echo'], 'speak', undefined, 'emergency')).status, 'accepted');
  assert.deepEqual(await s.say('c', ['Kitchen Echo'], 'speak', undefined, 'emergency'), { status: 'rejected', reason: 'rate_limited' });
  assert.equal((await s.say('plain', ['Kitchen Echo'])).status, 'accepted');
  assert.equal(s.adapter.writes.length, 3);
});

test('set_volume clamps to the ceiling, validates level and target, and journals no names', async () => {
  const s = start('allow', () => ({ status: 'response_received', body: '' }));
  const ctx = { principal: 'owner', client: 'chatgpt' };
  assert.deepEqual(await s.service.setVolume(ctx, { device: 'Kitchen Echo', level: 150 }), { status: 'rejected', reason: 'invalid_level' });
  assert.deepEqual(await s.service.setVolume(ctx, { device: 'Hall Echo', level: 30 }), { status: 'rejected', reason: 'target_not_allowed' });
  assert.deepEqual(await s.service.setVolume(ctx, { device: 'Bedroom Echo', level: 30 }), { status: 'rejected', reason: 'device_offline' });
  assert.equal(s.adapter.writes.length, 0);
  const reply = await s.service.setVolume(ctx, { device: 'Kitchen Echo', level: 95 });
  assert.equal(reply.status, 'accepted');
  assert.equal(reply.level, 70);
  assert.deepEqual(s.adapter.calls.find((c) => c.method === 'setVolume')?.args, ['SER-KITCHEN-1', 70]);
  const rows = JSON.stringify((s.journal as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db.prepare('SELECT * FROM operations').all());
  assert.doesNotMatch(rows, /Kitchen|SER-KITCHEN/);
});

test('get_volume reads an allowed Echo without approval, journaling or writes', async () => {
  const s = start('approve');
  const ctx = { principal: 'owner', client: 'chatgpt' };
  s.adapter.mediaVolume = async () => ({ status: 'available', level: 30, fetchedAt: 't', freshness: 'unknown' });
  assert.deepEqual(await s.service.getVolume(ctx, { device: 'Kitchen Echo' }), { status: 'ok', levelAlexa: 3, fetchedAt: 't' });
  assert.deepEqual(await s.service.getVolume(ctx, { device: 'Hall Echo' }), { status: 'rejected', reason: 'target_not_allowed' });
  assert.deepEqual(await s.service.getVolume(ctx, { device: 'Bedroom Echo' }), { status: 'rejected', reason: 'device_offline' });
  s.adapter.mediaVolume = async () => ({ status: 'unavailable', fetchedAt: 't', freshness: 'unknown' });
  assert.deepEqual(await s.service.getVolume(ctx, { device: 'Kitchen Echo' }), { status: 'unavailable' });
  assert.equal(s.adapter.writes.length, 0);
});

test('get_volume refuses a group when a member is switched off, like set_volume', async () => {
  const devices = [
    { accountName: 'Kitchen', serialNumber: 'kitchen', online: true, clusterMembers: [] as string[] },
    { accountName: 'Everywhere', serialNumber: 'group', online: true, deviceFamily: 'WHA', clusterMembers: ['kitchen'] },
  ];
  const adapter = new FakeAlexa({ echo: { devices } });
  adapter.mediaVolume = async () => ({ status: 'available', level: 30, fetchedAt: 't', freshness: 'unknown' });
  const journal = new SqliteJournal(':memory:');
  const grants = journal.standingGrants(Buffer.alloc(32, 31));
  const context = { principal: 'owner', client: 'client' };
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: ['*'],
    clientPermission: (ctx, target, action) => grants.speechPermission(ctx.principal, ctx.client, target.serial, action).mode,
  }, undefined);
  try {
    assert.equal((await service.getVolume(context, { device: 'Everywhere' })).status, 'ok');
    grants.setSpeechPermission('owner', 'client', 'kitchen', 'volume', 'off', 0, new Date());
    assert.deepEqual(await service.getVolume(context, { device: 'Everywhere' }), { status: 'rejected', reason: 'target_not_allowed' });
  } finally { journal.close(); }
});

test('set_volume needs approval when the policy is approve', async () => {
  const s = start('approve');
  const reply = await s.service.setVolume({ principal: 'owner', client: 'chatgpt' }, { device: 'Kitchen Echo', level: 30 }, { canElicit: false });
  assert.notEqual(reply.status, 'accepted');
  assert.equal(s.adapter.writes.length, 0);
});

function flagged(catalogJson: string, policy: SpeakPolicy = 'approve', urgentReasons = ['emergency']) {
  const adapter = new FakeAlexa({ echo, write: () => ({ status: 'response_received', body: '' }) } as never);
  const catalog = parseCatalog(catalogJson);
  const service = new SpeechService(adapter, new SqliteJournal(':memory:'), { policy, targets: ['*'], urgentReasons, catalog: () => catalog }, new ApprovalSigner(Buffer.alloc(32, 7)));
  return { adapter, service, ctx: { principal: 'owner', client: 'chatgpt' } };
}
const entry = (speaker: unknown) => ({ category: 'other', speaker });

test('speaker flags in the catalog replace SPEAK_TARGETS and default to off', async () => {
  const s = flagged(JSON.stringify({ version: 1, devices: { 'SER-KITCHEN-1': entry({ announce: true }), 'SER-HALL-3': entry({}) } }), 'allow');
  assert.deepEqual(await s.service.speakers(), [{ name: 'Kitchen Echo', online: true }]);
  assert.deepEqual(await s.service.say(s.ctx, { text: 'hi', mode: 'speak', devices: ['Hall Echo'] }), { status: 'rejected', reason: 'target_not_allowed' });
  assert.equal((await s.service.say(s.ctx, { text: 'hi', mode: 'speak', devices: ['Kitchen Echo'] })).status, 'accepted');
  assert.deepEqual(await s.service.setVolume(s.ctx, { device: 'Kitchen Echo', level: 20 }), { status: 'rejected', reason: 'target_not_allowed' });
});

test('notification-only catalog settings do not alter legacy speech permissions', async () => {
  const s = flagged(JSON.stringify({ version: 1, devices: { 'SER-KITCHEN-1': { category: 'other', personalNotifications: true } } }), 'allow');
  assert.equal((await s.service.say(s.ctx, { text: 'hi', mode: 'speak', devices: ['Kitchen Echo'] })).status, 'accepted');
});

test('urgent bypass needs the urgent flag, otherwise approval is asked; volume honours the speaker ceiling', async () => {
  const s = flagged(JSON.stringify({ version: 1, devices: { 'SER-KITCHEN-1': entry({ announce: true, volume: true, volumeMax: 40 }), 'SER-HALL-3': entry({ announce: true, urgent: true }) } }));
  const noFlag = await s.service.say(s.ctx, { text: 'help', mode: 'speak', devices: ['Kitchen Echo'], reason: 'emergency' });
  assert.notEqual(noFlag.status, 'accepted');
  assert.equal((await s.service.say(s.ctx, { text: 'help', mode: 'speak', devices: ['Hall Echo'], reason: 'emergency' })).status, 'accepted');
  assert.equal((await s.service.setVolume(s.ctx, { device: 'Kitchen Echo', level: 90 }, { canElicit: false })).status !== 'accepted', true);
  const allowAll = flagged(JSON.stringify({ version: 1, devices: { 'SER-KITCHEN-1': entry({ volume: true, volumeMax: 40 }) } }), 'allow');
  const reply = await allowAll.service.setVolume(allowAll.ctx, { device: 'Kitchen Echo', level: 90 });
  assert.equal(reply.level, 40);
});

test('the catalog rejects unknown or malformed speaker flags', () => {
  for (const bad of [{ announce: 'yes' }, { loud: true }, { volumeMax: 101 }, { features: ['Camera!'] }, 'x']) {
    assert.throws(() => parseCatalog(JSON.stringify({ version: 1, devices: { a: entry(bad) } })));
  }
});

test('urgent speech boosts only opted-in quieter speakers, then restores each snapshot', async () => {
  const media: Record<string, unknown> = {
    'SER-KITCHEN-1': { volume: 10 },
    'SER-HALL-3': { volume: 80 },
  };
  const adapter = new FakeAlexa({
    echo,
    media,
    write: (call) => {
      if (call.method === 'setVolume') {
        assert.ok(journal.volumeRecovery.list().some((record) => record.phase === 'boost_dispatched' || record.phase === 'restore_dispatched'));
        media[String(call.args[0])] = { volume: call.args[1] };
      }
      return { status: 'response_received', body: '' };
    },
  });

  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true, volumeMax: 60 }),
    'SER-HALL-3': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
  } }));
  const journal = new SqliteJournal(':memory:');
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
  const service = new SpeechService(adapter, journal, { policy: 'approve', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, () => clock.at, manager);
  try {
    const reply = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo', 'Hall Echo'], reason: 'emergency' });
    assert.equal(reply.status, 'accepted');
    assert.deepEqual(adapter.writes.map((w) => w.method), ['setVolume', 'speak']);
    assert.deepEqual(adapter.writes[0]?.args, ['SER-KITCHEN-1', 60]);
    const recovery = journal.volumeRecovery.list()[0];
    assert.ok(recovery);
    clock.at = new Date('2026-01-01T10:01:00Z');
    await manager.reconcile(recovery.id);
    assert.deepEqual(adapter.writes.map((w) => w.method), ['setVolume', 'speak', 'setVolume']);
    assert.deepEqual(adapter.writes[2]?.args, ['SER-KITCHEN-1', 10]);
    assert.equal(journal.volumeRecovery.get(recovery.id)?.phase, 'restored');
  } finally { manager.close(); journal.close(); }
});

test('snapshot persistence failure does not block urgent speech or dispatch a boost', async () => {
  const adapter = new FakeAlexa({
    echo,
    media: { 'SER-KITCHEN-1': { volume: 10 } },
    write: () => ({ status: 'response_received', body: '' }),
  });
  const journal = new SqliteJournal(':memory:');
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
  } }));
  journal.volumeRecovery.create = () => { throw new Error('disk failure'); };
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, undefined, manager);
  try {
    const reply = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo'], reason: 'emergency' });
    assert.equal(reply.status, 'accepted');
    assert.deepEqual(adapter.writes.map((w) => w.method), ['speak']);
  } finally { manager.close(); journal.close(); }
});

test('urgent speech tracks accepted but unobserved and uncertain boosts without restoring them', async () => {
  for (const [boostResult, speechResult] of [['accepted', 'accepted'], ['unknown', 'accepted'], ['accepted', 'unknown']] as const) {
    const adapter = new FakeAlexa({
      echo, media: { 'SER-KITCHEN-1': { volume: 10 } },
      write: (call) => (call.method === 'setVolume' && boostResult === 'unknown') || (call.method === 'speak' && speechResult === 'unknown')
        ? { status: 'unknown' } : { status: 'response_received', body: '' },
    });
    const journal = new SqliteJournal(':memory:');
    const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
      'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
    } }));
    const clock = { at: new Date('2026-01-01T10:00:00Z') };
    const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
    const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, () => clock.at, manager);
    try {
      const reply = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo'], reason: 'emergency' });
      assert.equal(reply.status, speechResult);
      const record = journal.volumeRecovery.list()[0];
      assert.ok(record);
      assert.equal(record.phase, boostResult === 'accepted' ? 'boost_write_accepted' : 'boost_unknown');
      assert.equal(journal.volumeRecovery.speeches(record.id)[0]?.state, speechResult === 'accepted' ? 'settled' : 'inflight');
      assert.ok(record.deadline);
      clock.at = new Date('2026-01-01T10:10:00Z');
      manager.start();
      await manager.reconcile(record.id);
      assert.deepEqual(adapter.writes.map((call) => call.method), ['setVolume', 'speak']);
    } finally { manager.close(); journal.close(); }
  }
});

test('unobserved boost refuses speech if its dispatch marker cannot be persisted', async () => {
  const adapter = new FakeAlexa({ echo, media: { 'SER-KITCHEN-1': { volume: 10 } }, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
  } }));
  journal.volumeRecovery.beginSpeech = () => { throw new Error('marker failed'); };
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, undefined, manager);
  try {
    const reply = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo'], reason: 'emergency' });
    assert.equal(reply.status, 'not_dispatched');
    assert.deepEqual(adapter.writes.map((call) => call.method), ['setVolume']);
    assert.equal(journal.volumeRecovery.list()[0]?.phase, 'boost_write_accepted');
  } finally { manager.close(); journal.close(); }
});

test('urgent speech proceeds without a boost when readback is unavailable or opt-in is missing', async () => {
  const adapter = new FakeAlexa({ echo, media: { 'SER-KITCHEN-1': {} }, write: () => ({ status: 'response_received', body: '' }) });
  const journal = new SqliteJournal(':memory:');
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
    'SER-HALL-3': entry({ announce: true, urgent: true, volume: true }),
  } }));
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, undefined, manager);
  try {
    const reply = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo', 'Hall Echo'], reason: 'emergency' });
    assert.equal(reply.status, 'accepted');
    assert.deepEqual(adapter.writes.map((w) => w.method), ['speak']);
    assert.deepEqual(adapter.calls.filter((call) => call.method === 'mediaVolume').map((call) => call.args), [['SER-KITCHEN-1']]);
    assert.deepEqual(journal.volumeRecovery.list(), []);
  } finally { manager.close(); journal.close(); }
});

test('only authorized urgent calls can boost and every applicable ceiling is enforced', async () => {
  const cases: Array<{ speaker: Record<string, unknown>; reason?: string; text?: string; expected: string; boost?: number }> = [
    { speaker: { announce: true, urgent: true, volume: true, urgentBoost: true }, reason: 'emergency', expected: 'accepted', boost: 50 },
    { speaker: { announce: true, urgent: true, volume: true, urgentBoost: true, volumeMax: 40 }, reason: 'emergency', expected: 'accepted', boost: 40 },
    { speaker: { announce: true, urgent: true, volume: true, urgentBoost: true, urgentVolume: 30 }, reason: 'emergency', expected: 'accepted', boost: 30 },
    { speaker: { announce: true, volume: true, urgentBoost: true }, reason: 'emergency', expected: 'accepted' },
    { speaker: { announce: true, urgent: true, urgentBoost: true }, reason: 'emergency', expected: 'accepted' },
    { speaker: { announce: true, urgent: true, volume: true }, reason: 'emergency', expected: 'accepted' },
    { speaker: { announce: true, urgent: true, volume: true, urgentBoost: true }, reason: 'other', expected: 'accepted' },
    { speaker: { urgent: true, volume: true, urgentBoost: true }, reason: 'emergency', expected: 'rejected' },
    { speaker: { announce: true, urgent: true, volume: true, urgentBoost: true }, reason: 'emergency', text: '<invalid>', expected: 'rejected' },
  ];
  for (const item of cases) {
    const media: Record<string, unknown> = { 'SER-KITCHEN-1': { volume: 10 } };
    const adapter = new FakeAlexa({
      echo, media,
      write: (call) => {
        if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
        return { status: 'response_received', body: '' };
      },
    });
    const journal = new SqliteJournal(':memory:');
    const catalog = parseCatalog(JSON.stringify({ version: 1, devices: { 'SER-KITCHEN-1': entry(item.speaker) } }));
    const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
    const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], volumeMax: 50, catalog: () => catalog }, undefined, undefined, manager);
    try {
      const reply = await service.say({ principal: 'owner', client: 'test' }, { text: item.text ?? 'Attention', mode: 'announce', devices: ['Kitchen Echo'], reason: item.reason });
      assert.equal(reply.status, item.expected);
      const writes = adapter.writes.filter((call) => call.method === 'setVolume');
      assert.deepEqual(writes.map((call) => call.args[1]), item.boost === undefined ? [] : [item.boost]);
    } finally { manager.close(); journal.close(); }
  }
});

test('urgent rate limiting refuses before volume or speech dispatch', async () => {
  const media: Record<string, unknown> = { 'SER-KITCHEN-1': { volume: 10 } };
  const adapter = new FakeAlexa({
    echo, media,
    write: (call) => {
      if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
      return { status: 'response_received', body: '' };
    },
  });
  const journal = new SqliteJournal(':memory:');
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
  } }));
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], urgentLimit: 1, catalog: () => catalog }, undefined, undefined, manager);
  try {
    const request = { text: 'Attention', mode: 'announce' as const, devices: ['Kitchen Echo'], reason: 'emergency' };
    assert.equal((await service.say({ principal: 'owner', client: 'test' }, request)).status, 'accepted');
    assert.deepEqual(await service.say({ principal: 'owner', client: 'test' }, request), { status: 'rejected', reason: 'rate_limited' });
    assert.deepEqual(adapter.writes.map((call) => call.method), ['setVolume', 'speak']);
  } finally { manager.close(); journal.close(); }
});

test('speech dispatch is durably reserved and a late callback extends the restore deadline', async () => {
    const media: Record<string, unknown> = { 'SER-KITCHEN-1': { volume: 10 } };
    let release!: () => void;
    let notify!: () => void;
    const dispatched = new Promise<void>((resolve) => { notify = resolve; });
    const adapter = new FakeAlexa({
      echo, media,
      write: (call) => {
        if (call.method === 'setVolume') {
          media[String(call.args[0])] = { volume: call.args[1] };
          return { status: 'response_received', body: '' };
        }
        notify();
        return new Promise((resolve) => { release = () => resolve({ status: 'response_received', body: '' }); });
      },
    });
    const clock = { at: new Date('2026-01-01T10:00:00Z') };
    const journal = new SqliteJournal(':memory:');
    const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
      'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
    } }));
    const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
    const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, () => clock.at, manager);
    try {
      const pending = service.say({ principal: 'owner', client: 'test' }, { text: 'private message', mode: 'announce', devices: ['Kitchen Echo'], reason: 'emergency' });
      await dispatched;
      const record = journal.volumeRecovery.list()[0];
      assert.ok(record);
      assert.equal(journal.volumeRecovery.speeches(record.id)[0]?.state, 'inflight');
      assert.equal(record.deadline, '2026-01-01T10:00:12.000Z');
      assert.doesNotMatch(JSON.stringify(journal.volumeRecovery.list()), /private message|Kitchen|SER-KITCHEN/);
      clock.at = new Date('2026-01-01T10:00:30Z');
      await manager.reconcile(record.id);
      assert.equal(adapter.writes.length, 2);
      release();
      assert.equal((await pending).status, 'accepted');
      assert.equal(journal.volumeRecovery.get(record.id)?.deadline, '2026-01-01T10:00:42.000Z');
      clock.at = new Date('2026-01-01T10:00:43Z');
      await manager.reconcile(record.id);
      assert.equal(journal.volumeRecovery.get(record.id)?.phase, 'restored');
    } finally { manager.close(); journal.close(); }
  });

test('failed or uncertain speech is not followed by a guessed restore', async () => {
    for (const speechResponse of [{ status: 'unknown' } as const, { status: 'response_received', body: { success: false } } as const]) {
      const media: Record<string, unknown> = { 'SER-KITCHEN-1': { volume: 10 } };
      const adapter = new FakeAlexa({
        echo, media,
        write: (call) => {
          if (call.method === 'setVolume') {
            media[String(call.args[0])] = { volume: call.args[1] };
            return { status: 'response_received', body: '' };
          }
          return speechResponse;
        },
      });
      const journal = new SqliteJournal(':memory:');
      const clock = { at: new Date('2026-01-01T10:00:00Z') };
      const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
        'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
      } }));
      const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
      const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, () => clock.at, manager);
      try {
        const result = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo'], reason: 'emergency' });
        assert.notEqual(result.status, 'accepted');
        const record = journal.volumeRecovery.list()[0];
        assert.ok(record);
        clock.at = new Date('2026-01-01T10:01:00Z');
        await manager.reconcile(record.id);
        assert.deepEqual(adapter.writes.map((call) => call.method), ['setVolume', 'speak']);
        assert.equal(journal.volumeRecovery.speeches(record.id)[0]?.state, 'inflight');
      } finally { manager.close(); journal.close(); }
    }
});

test('an overlapping reservation failure refuses all speech and safely releases other prepared speakers', async () => {
      const media: Record<string, unknown> = {
        'SER-KITCHEN-1': { volume: 10 },
        'SER-HALL-3': { volume: 20 },
      };
      const adapter = new FakeAlexa({
        echo, media,
        write: (call) => {
          if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
          return { status: 'response_received', body: '' };
        },
      });
      const clock = { at: new Date('2026-01-01T10:00:00Z') };
      const journal = new SqliteJournal(':memory:');
      const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
        'SER-KITCHEN-1': entry({ announce: true, urgent: true }),
        'SER-HALL-3': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
      } }));
      let manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
      const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, () => clock.at, manager);
      try {
        const first = randomUUID();
        const kitchen = await manager.prepare('SER-KITCHEN-1', 70, first, 20_000);
        assert.ok(kitchen);
        manager.beginSpeech([kitchen], first);
        manager.finishSpeech([kitchen], first, true);
        const reserve = journal.volumeRecovery.reserveSpeech.bind(journal.volumeRecovery);
        journal.volumeRecovery.reserveSpeech = (id, operation, duration) => {
          if (id === kitchen) throw new Error('disk failure');
          return reserve(id, operation, duration);
        };
        const reply = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo', 'Hall Echo'], reason: 'emergency' });
        assert.equal(reply.status, 'not_dispatched');
        assert.equal(adapter.writes.filter((call) => call.method === 'speak').length, 0);
        const hall = journal.volumeRecovery.list().find((record) => record.id !== kitchen);
        assert.ok(hall);
        assert.equal(journal.volumeRecovery.speeches(hall.id)[0]?.state, 'cancelled');
        assert.equal(journal.volumeRecovery.get(kitchen)?.original, 10);
        manager.close();
        manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
        manager.start();
        clock.at = new Date('2026-01-01T10:01:00Z');
        await manager.reconcile(kitchen);
        await manager.reconcile(hall.id);
        assert.equal(journal.volumeRecovery.get(kitchen)?.phase, 'restored');
        assert.equal(journal.volumeRecovery.get(hall.id)?.phase, 'restored');
        assert.deepEqual(media, { 'SER-KITCHEN-1': { volume: 10 }, 'SER-HALL-3': { volume: 20 } });
      } finally { manager.close(); journal.close(); }
});

test('unreadable recovery state or an unsaved dispatch marker refuses the entire urgent speech', async () => {
      for (const failure of ['lookup', 'marker'] as const) {
        const media: Record<string, unknown> = { 'SER-KITCHEN-1': { volume: 10 }, 'SER-HALL-3': { volume: 20 } };
        const adapter = new FakeAlexa({
          echo, media,
          write: (call) => {
            if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
            return { status: 'response_received', body: '' };
          },
        });
        const journal = new SqliteJournal(':memory:');
        const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
          'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
          'SER-HALL-3': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
        } }));
        const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
        const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, undefined, manager);
        try {
          if (failure === 'lookup') journal.volumeRecovery.activeFor = () => { throw new Error('disk failure'); };
          else {
            const begin = journal.volumeRecovery.beginSpeech.bind(journal.volumeRecovery);
            let count = 0;
            journal.volumeRecovery.beginSpeech = (id, operation, now) => {
              if (++count === 2) throw new Error('disk failure');
              return begin(id, operation, now);
            };
          }
          const result = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo', 'Hall Echo'], reason: 'emergency' });
          assert.equal(result.status, 'not_dispatched', failure);
          assert.equal(adapter.writes.filter((call) => call.method === 'speak').length, 0);
          for (const record of journal.volumeRecovery.list()) {
            assert.equal(journal.volumeRecovery.speeches(record.id)[0]?.state, 'cancelled');
          }
        } finally { manager.close(); journal.close(); }
      }
});

test('failed cleanup leaves an unsent reservation unresolved across restart', async () => {
  const media: Record<string, unknown> = { 'SER-KITCHEN-1': { volume: 10 } };
  const adapter = new FakeAlexa({
    echo, media,
    write: (call) => {
      if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
      return { status: 'response_received', body: '' };
    },
  });
  const journal = new SqliteJournal(':memory:');
  const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
    'SER-KITCHEN-1': entry({ announce: true, urgent: true, volume: true, urgentBoost: true }),
  } }));
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  let manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
  const service = new SpeechService(adapter, journal, { policy: 'allow', targets: [], urgentReasons: ['emergency'], catalog: () => catalog }, undefined, () => clock.at, manager);
  try {
    journal.volumeRecovery.beginSpeech = () => { throw new Error('marker failed'); };
    journal.volumeRecovery.cancelUnsentSpeech = () => { throw new Error('cleanup failed'); };
    const result = await service.say({ principal: 'owner', client: 'test' }, { text: 'Attention', mode: 'announce', devices: ['Kitchen Echo'], reason: 'emergency' });
    assert.equal(result.status, 'not_dispatched');
    const record = journal.volumeRecovery.list()[0];
    assert.ok(record);
    assert.equal(journal.volumeRecovery.speeches(record.id)[0]?.state, 'reserved');
    manager.close();
    manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.at, async () => {});
    manager.start();
    clock.at = new Date('2026-01-01T10:10:00Z');
    await manager.reconcile(record.id);
    assert.deepEqual(adapter.writes.map((call) => call.method), ['setVolume']);
    assert.equal(journal.volumeRecovery.get(record.id)?.phase, 'boost_accepted');
  } finally { manager.close(); journal.close(); }
});

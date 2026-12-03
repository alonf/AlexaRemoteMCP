import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import './support/no-network.js';
import { createAdminHandler } from '../src/admin-api.js';
import { CatalogService } from '../src/catalog-service.js';
import { CatalogStore, parseCatalog } from '../src/catalog.js';
import { createHttpServer } from '../src/http-server.js';
import { PersonalService } from '../src/personal-service.js';
import { ScheduledAnnouncementService } from '../src/scheduled-announcement-service.js';
import { StandingGrantAdmin } from '../src/standing-grant-admin.js';
import { SpeechService } from '../src/speech-service.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { FakeAlexa } from './support/fake-alexa.js';

function setup(path = ':memory:') {
  const clock = { at: new Date('2026-01-01T09:00:00Z') };
  const adapter = new FakeAlexa({
    echo: { devices: [
      { serialNumber: 'one', accountName: 'Kitchen', online: true, clusterMembers: [] },
      { serialNumber: 'two', accountName: 'Office', online: true, clusterMembers: [] },
      { serialNumber: 'group', accountName: 'Downstairs', online: true, clusterMembers: ['one', 'two'] },
      { serialNumber: 'everywhere', accountName: 'Everywhere', online: true, deviceFamily: 'WHA', clusterMembers: ['one'] },
    ] },
    write: () => ({ status: 'response_received', body: { success: true } }),
  });
  const journal = new SqliteJournal(path);
  const key = Buffer.alloc(32, 31);
  const grants = journal.standingGrants(key);
  const store = journal.scheduledAnnouncements(key);
  const speech = new SpeechService(adapter, journal, { policy: 'approve', targets: ['*'], sharedLimit: 20 }, undefined, () => clock.at);
  const service = new ScheduledAnnouncementService(store, grants, speech, () => clock.at);
  const context = (operationKey: string) => ({ principal: 'owner', client: 'albert', operationKey });
  const input = { text: 'Please plug in the car', destination: 'Everywhere', dueAt: '2026-01-01T10:00:00Z' };
  return { clock, adapter, journal, grants, store, service, speech, context, input };
}

async function grantEverywhere(s: ReturnType<typeof setup>) {
  const destination = (await s.speech.scheduledDestinations()).find((item) => item.name === 'Everywhere');
  assert.ok(destination);
  return s.grants.replaceScheduledAnnouncementGrant('owner', 'albert', { mode: 'selected', targets: [destination.id] }, s.clock.at);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('one fresh delivery inventory permits a slow read within the cutoff, but never a late send', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('slow-read'), s.input);
    await s.service.schedule(s.context('late-read'), { ...s.input, dueAt: '2026-01-01T10:00:00.001Z' });
    const read = s.adapter.echoDevices.bind(s.adapter);
    const first = deferred<Awaited<ReturnType<typeof read>>>();
    const second = deferred<Awaited<ReturnType<typeof read>>>();
    const inventory = await read();
    let reads = 0;
    s.adapter.echoDevices = () => (++reads === 1 ? first.promise : second.promise);
    s.clock.at = new Date('2026-01-01T10:00:01Z');
    const delivery = s.service.deliver();
    s.clock.at = new Date('2026-01-01T10:00:15Z');
    first.resolve(inventory);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(s.adapter.writes.length, 1);
    s.clock.at = new Date('2026-01-01T10:01:00.002Z');
    second.resolve(inventory);
    await delivery;
    assert.equal(reads, 2);
    assert.equal(s.service.status(s.context('slow-read')).state, 'accepted');
    assert.equal(s.service.status(s.context('late-read')).state, 'missed');
    assert.equal(s.adapter.writes.length, 1);
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('the 60-second dispatch cutoff is inclusive', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('cutoff-boundary'), s.input);
    s.clock.at = new Date('2026-01-01T10:01:00Z');
    await s.service.deliver();
    assert.equal(s.service.status(s.context('cutoff-boundary')).state, 'accepted');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('coincident jobs proceed independently and a job waiting for inventory remains cancellable', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    const first = await s.service.schedule(s.context('blocked-inventory'), s.input);
    await s.service.schedule(s.context('independent-job'), { ...s.input, dueAt: '2026-01-01T10:00:00.001Z' });
    assert.ok('id' in first && first.id);
    const read = s.adapter.echoDevices.bind(s.adapter);
    const waiting = deferred<Awaited<ReturnType<typeof read>>>();
    const inventory = await read();
    let reads = 0;
    s.adapter.echoDevices = () => ++reads === 1 ? waiting.promise : read();
    s.clock.at = new Date('2026-01-01T10:00:01Z');
    const delivery = s.service.deliver();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(s.service.status(s.context('independent-job')).state, 'accepted');
    assert.equal(s.store.cancel('owner', first.id, s.clock.at), true);
    waiting.resolve(inventory);
    await delivery;
    assert.equal(s.service.status(s.context('blocked-inventory')).state, 'cancelled');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('a later timer pass handles new due jobs and expires an indefinitely slow inventory read', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('hung-read'), s.input);
    await s.service.schedule(s.context('later-job'), { ...s.input, dueAt: '2026-01-01T10:00:10Z' });
    const read = s.adapter.echoDevices.bind(s.adapter);
    const inventory = await read();
    const waiting = deferred<Awaited<ReturnType<typeof read>>>();
    let reads = 0;
    s.adapter.echoDevices = () => ++reads === 1 ? waiting.promise : read();
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    const first = s.service.deliver();
    s.clock.at = new Date('2026-01-01T10:00:10Z');
    await s.service.deliver();
    assert.equal(s.service.status(s.context('later-job')).state, 'accepted');
    s.clock.at = new Date('2026-01-01T10:01:00.001Z');
    await s.service.deliver();
    assert.equal(s.service.status(s.context('hung-read')).state, 'missed');
    waiting.resolve(inventory);
    await first;
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.journal.close(); }
});

test('a stalled inventory read stops occupying a delivery after its cutoff', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('inventory-timeout'), s.input);
    const read = s.adapter.echoDevices.bind(s.adapter);
    const inventory = await read();
    const waiting = deferred<Awaited<ReturnType<typeof read>>>();
    s.adapter.echoDevices = () => waiting.promise;
    s.clock.at = new Date('2026-01-01T10:01:00Z');
    const hold = setTimeout(() => undefined, 3_000);
    try { await s.service.deliver(); } finally { clearTimeout(hold); }
    assert.equal(s.service.status(s.context('inventory-timeout')).state, 'missed');
    waiting.resolve(inventory);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('cancellation wins during journal preparation, and becomes impossible when dispatch starts', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    const first = await s.service.schedule(s.context('cancel-prepared'), s.input);
    assert.ok('id' in first && first.id);
    const opened = deferred<void>();
    const release = deferred<void>();
    const open = s.journal.open.bind(s.journal);
    s.journal.open = async (...args) => {
      const result = await open(...args);
      opened.resolve();
      await release.promise;
      return result;
    };
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    const delivery = s.service.deliver();
    await opened.promise;
    assert.equal(s.store.cancel('owner', first.id, s.clock.at), true);
    release.resolve();
    await delivery;
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(s.service.status(s.context('cancel-prepared')).state, 'cancelled');
  } finally { s.journal.close(); }
});

test('an in-progress Alexa call does not block another due job and cannot be cancelled', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    const first = await s.service.schedule(s.context('blocked-send'), s.input);
    await s.service.schedule(s.context('parallel-send'), { ...s.input, dueAt: '2026-01-01T10:00:00.001Z' });
    assert.ok('id' in first && first.id);
    const speak = s.adapter.speak.bind(s.adapter);
    const started = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    s.adapter.speak = async (...args) => {
      if (++calls === 1) { started.resolve(); await release.promise; }
      return speak(...args);
    };
    s.clock.at = new Date('2026-01-01T10:00:01Z');
    const delivery = s.service.deliver();
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(s.service.status(s.context('parallel-send')).state, 'accepted');
    assert.equal(s.store.cancel('owner', first.id, s.clock.at), false);
    release.resolve();
    await delivery;
    assert.equal(s.adapter.writes.length, 2);
  } finally { s.journal.close(); }
});

test('revocation and deadline are rechecked after journal preparation', async () => {
  for (const reason of ['revoked', 'late'] as const) {
    const s = setup();
    try {
      const grant = await grantEverywhere(s);
      await s.service.schedule(s.context(`preparation-${reason}`), s.input);
      const opened = deferred<void>();
      const release = deferred<void>();
      const open = s.journal.open.bind(s.journal);
      s.journal.open = async (...args) => {
        const result = await open(...args);
        opened.resolve();
        await release.promise;
        return result;
      };
      s.clock.at = new Date('2026-01-01T10:00:00Z');
      const delivery = s.service.deliver();
      await opened.promise;
      if (reason === 'revoked') s.grants.revoke('owner', grant.id, s.clock.at);
      else s.clock.at = new Date('2026-01-01T10:01:00.001Z');
      release.resolve();
      await delivery;
      assert.equal(s.adapter.writes.length, 0);
      assert.equal(s.service.status(s.context(`preparation-${reason}`)).state,
        reason === 'revoked' ? 'authorization_missing' : 'missed');
    } finally { s.journal.close(); }
  }
});

test('a failed durable dispatch transition never invokes Alexa or replays an uncertain send', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('dispatch-persistence'), s.input);
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void };
    db.exec(`CREATE TRIGGER fail_scheduled_dispatch BEFORE UPDATE OF state ON scheduled_announcements
      WHEN NEW.state = 'dispatching' BEGIN SELECT RAISE(ABORT, 'dispatch failure'); END`);
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(s.service.status(s.context('dispatch-persistence')).state, 'not_dispatched');
    db.exec('DROP TRIGGER fail_scheduled_dispatch');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('a failed pre-dispatch finish is not retried and recovery marks it missed', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('finish-persistence'), s.input);
    const read = s.adapter.echoDevices.bind(s.adapter);
    s.adapter.echoDevices = async () => { throw new Error('inventory unavailable'); };
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void };
    db.exec(`CREATE TRIGGER fail_scheduled_finish BEFORE UPDATE OF state ON scheduled_announcements
      WHEN NEW.state = 'not_dispatched' BEGIN SELECT RAISE(ABORT, 'finish failure'); END`);
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    db.exec('DROP TRIGGER fail_scheduled_finish');
    s.adapter.echoDevices = read;
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
    s.store.recover(s.clock.at);
    assert.equal(s.service.status(s.context('finish-persistence')).state, 'missed');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('a standing Everywhere grant plays once on time without a chat and reports acceptance, not playback', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    const queued = await s.service.schedule(s.context('schedule-one'), s.input);
    assert.equal(queued.status, 'scheduled');
    assert.ok('id' in queued && queued.id);
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    await s.service.deliver();
    assert.deepEqual(s.adapter.writes.map((call) => call.args), [[['one'], 'announce', s.input.text]]);
    assert.deepEqual(s.service.status(s.context('schedule-one')), { id: queued.id, state: 'accepted', playback: 'unconfirmed' });
    assert.equal((await s.service.schedule(s.context('schedule-one'), s.input)).status, 'accepted');
    assert.equal(s.adapter.writes.length, 1);
    const history = s.store.history('owner', s.clock.at);
    assert.equal(history[0]?.authorization, 'standing_permission');
    assert.equal(history[0]?.playback, 'unconfirmed');
    assert.deepEqual(history[0]?.targets, ['Kitchen']);
    assert.deepEqual(s.store.history('other', s.clock.at), []);
    assert.equal(s.store.history('owner', new Date(s.clock.at.getTime() + 30 * 24 * 60 * 60_000)).length, 0);
    assert.equal((await s.service.schedule(s.context('schedule-one'), s.input)).status, 'accepted');
  } finally { s.journal.close(); }
});

test('missing authorization and revoked grants never play', async () => {
  const s = setup();
  try {
    const grant = s.grants.replaceScheduledAnnouncementGrant('owner', 'albert', { mode: 'selected', targets: ['one'] }, s.clock.at);
    assert.equal((await s.service.schedule(s.context('unauthorized'), s.input)).status, 'pending');
    assert.equal((await s.service.schedule(s.context('revoked-key'), { ...s.input, destination: 'Kitchen' })).status, 'scheduled');
    s.grants.revoke('owner', grant.id, s.clock.at);
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(s.service.status(s.context('unauthorized')).state, 'authorization_missing');
    assert.equal(s.service.status(s.context('revoked-key')).state, 'authorization_missing');
  } finally { s.journal.close(); }
});

test('one-time owner approval is bound to the exact message, time and destination and cannot be reused', async () => {
  const s = setup();
  try {
    const ctx = s.context('approval-key');
    const queued = await s.service.schedule(ctx, s.input);
    assert.equal(queued.status, 'pending');
    assert.ok('id' in queued && queued.id);
    assert.equal(s.store.decide('owner', queued.id, true, s.clock.at), true);
    assert.equal((await s.service.schedule(ctx, { ...s.input, text: 'Different message' })).status, 'key_conflict');
    assert.equal((await s.service.schedule(ctx, { ...s.input, destination: 'Kitchen' })).status, 'key_conflict');
    assert.equal((await s.service.schedule(ctx, { ...s.input, dueAt: '2026-01-01T11:00:00Z' })).status, 'key_conflict');
    assert.equal((await s.service.schedule(s.context('another-key'), s.input)).status, 'pending');
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 1);
    assert.equal(s.store.decide('owner', queued.id, true, s.clock.at), false);
    assert.ok(s.store.history('owner', s.clock.at).some((item) => item.id === queued.id
      && item.authorization === 'owner_approval' && item.playback === 'unconfirmed'));
  } finally { s.journal.close(); }
});

test('scheduled history persistence is encrypted and failure does not record an approval decision', async () => {
  const s = setup();
  try {
    const queued = await s.service.schedule(s.context('history-failure'), s.input);
    assert.ok('id' in queued && queued.id);
    const id = queued.id;
    const db = Reflect.get(s.journal, 'db') as { exec: (sql: string) => void; prepare: (sql: string) => { all: () => unknown } };
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM scheduled_announcement_history').all()), /Please plug|albert|Kitchen/);
    db.exec(`CREATE TRIGGER fail_scheduled_history BEFORE UPDATE ON scheduled_announcement_history
      BEGIN SELECT RAISE(ABORT, 'history failure'); END`);
    assert.throws(() => s.store.decide('owner', id, false, s.clock.at));
    assert.equal(s.service.status(s.context('history-failure')).state, 'pending');
    db.exec('DROP TRIGGER fail_scheduled_history');
    assert.equal(s.store.decide('owner', queued.id, false, s.clock.at), true);
    const history = s.store.history('owner', s.clock.at);
    assert.equal(history[0]?.state, 'declined');
    assert.equal(history[0]?.text, s.input.text);
    assert.equal(history[0]?.authorization, 'not_approved');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('changing a pending record to scheduled without owner approval does not authorize playback', async () => {
  const s = setup();
  try {
    await s.service.schedule(s.context('tampered-key'), s.input);
    const db = (s.journal as unknown as { db: { exec: (sql: string) => void } }).db;
    db.exec("UPDATE scheduled_announcements SET state = 'scheduled'");
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(s.service.status(s.context('tampered-key')).state, 'authorization_missing');
  } finally { s.journal.close(); }
});

test('missed and interrupted schedules are never replayed after recovery', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('missed-key'), s.input);
    s.clock.at = new Date('2026-01-01T10:00:01Z');
    s.store.recover(s.clock.at);
    await s.service.deliver();
    assert.equal(s.service.status(s.context('missed-key')).state, 'missed');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('a group grant is tied to its membership and does not grant individual speakers', async () => {
  const s = setup();
  try {
    const destinations = await new SpeechService(s.adapter, s.journal, { policy: 'approve', targets: ['*'] }, undefined).scheduledDestinations();
    const group = destinations.find((destination) => destination.name === 'Downstairs');
    assert.ok(group);
    s.grants.replaceScheduledAnnouncementGrant('owner', 'albert', { mode: 'selected', targets: [group.id] }, s.clock.at);
    assert.equal((await s.service.schedule(s.context('group-key'), { ...s.input, destination: 'Downstairs' })).status, 'scheduled');
    assert.equal((await s.service.schedule(s.context('individual-key'), { ...s.input, destination: 'Kitchen' })).status, 'pending');
    const inventory = await s.adapter.echoDevices() as { devices: Array<{ serialNumber: string; clusterMembers: string[] }> };
    const mutableGroup = inventory.devices.find((item) => item.serialNumber === 'group');
    assert.ok(mutableGroup);
    mutableGroup.clusterMembers = ['one'];
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(s.service.status(s.context('group-key')).state, 'target_changed');
  } finally { s.journal.close(); }
});

test('Everywhere remains its named group and does not include unrelated newly discovered speakers', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('everywhere-change'), s.input);
    const inventory = await s.adapter.echoDevices() as { devices: Array<{ serialNumber: string; accountName: string; online: boolean; clusterMembers: string[] }> };
    inventory.devices.push({ serialNumber: 'three', accountName: 'Bedroom', online: true, clusterMembers: [] });
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.deepEqual(s.adapter.writes.map((call) => call.args), [[['one'], 'announce', s.input.text]]);
    assert.equal(s.service.status(s.context('everywhere-change')).state, 'accepted');
  } finally { s.journal.close(); }
});

test('Everywhere is not synthesized from individual speakers when the named group is absent', async () => {
  const s = setup();
  try {
    const inventory = await s.adapter.echoDevices() as { devices: Array<{ serialNumber: string }> };
    inventory.devices.splice(inventory.devices.findIndex((item) => item.serialNumber === 'everywhere'), 1);
    const result = await s.service.schedule(s.context('missing-everywhere'), s.input);
    assert.equal(result.status, 'rejected');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('a group change in the fresh delivery inventory prevents invocation', async () => {
  const s = setup();
  try {
    const destinations = await new SpeechService(s.adapter, s.journal, { policy: 'approve', targets: ['*'] }, undefined).scheduledDestinations();
    const group = destinations.find((destination) => destination.name === 'Downstairs');
    assert.ok(group);
    s.grants.replaceScheduledAnnouncementGrant('owner', 'albert', { mode: 'selected', targets: [group.id] }, s.clock.at);
    await s.service.schedule(s.context('race-group'), { ...s.input, destination: 'Downstairs' });
    const read = s.adapter.echoDevices.bind(s.adapter);
    let reads = 0;
    s.adapter.echoDevices = async () => {
      const inventory = await read() as { devices: Array<{ serialNumber: string; clusterMembers: string[] }> };
      reads++;
      inventory.devices.find((item) => item.serialNumber === 'group')!.clusterMembers = ['one'];
      return inventory;
    };
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(reads, 1);
    assert.equal(s.service.status(s.context('race-group')).state, 'target_changed');
  } finally { s.journal.close(); }
});

test('unknown group membership cannot authorize an announcement', async () => {
  const s = setup();
  try {
    const inventory = await s.adapter.echoDevices() as { devices: Array<Record<string, unknown>> };
    const group = inventory.devices.find((item) => item.serialNumber === 'group');
    assert.ok(group);
    delete group.clusterMembers;
    await assert.rejects(s.service.schedule(s.context('unknown-group'), { ...s.input, destination: 'Downstairs' }));
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('claimed deliveries become unknown on restart and sensitive payload is encrypted', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('crash-key'), s.input);
    const db = (s.journal as unknown as { db: { prepare: (sql: string) => { all: () => unknown[] } } }).db;
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM scheduled_announcements').all()), /Please plug|Kitchen|Office/);
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    const jobs = s.store.due(s.clock.at, 60_000);
    assert.equal(jobs.length, 1);
    assert.equal(s.store.beginDispatch(jobs[0]!.id), true);
    s.store.recover(s.clock.at);
    await s.service.deliver();
    assert.equal(s.service.status(s.context('crash-key')).state, 'unknown');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.journal.close(); }
});

test('a queued schedule and grant survive a restart before the scheduled time', async () => {
  const dir = mkdtempSync(join(process.cwd(), 'scheduled-announcement-'));
  const path = join(dir, 'journal.sqlite');
  const s = setup(path);
  try {
    await grantEverywhere(s);
    await s.service.schedule(s.context('restart-key'), s.input);
    s.journal.close();
    const journal = new SqliteJournal(path);
    try {
      const key = Buffer.alloc(32, 31);
      const store = journal.scheduledAnnouncements(key);
      const speech = new SpeechService(s.adapter, journal, { policy: 'approve', targets: ['*'] }, undefined, () => s.clock.at);
      const service = new ScheduledAnnouncementService(store, journal.standingGrants(key), speech, () => s.clock.at);
      service.start();
      s.clock.at = new Date('2026-01-01T10:00:00Z');
      await service.deliver();
      assert.equal(s.adapter.writes.length, 1);
      assert.equal(service.status(s.context('restart-key')).state, 'accepted');
      assert.equal(store.history('owner', s.clock.at)[0]?.text, s.input.text);
      service.close();
    } finally { journal.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('scheduled grants are independent of personal notifications and require an owner-reviewed scope', async () => {
  const s = setup();
  try {
    const speech = new SpeechService(s.adapter, s.journal, { policy: 'approve', targets: ['*'] }, undefined, () => s.clock.at);
    const admin = new StandingGrantAdmin(s.grants, undefined, async () => [{ id: 'albert', name: 'Albert' }], () => s.clock.at, speech);
    assert.deepEqual(admin.list('owner'), { grants: [] });
    const draft = await admin.preview('owner', { client: 'albert', policy: 'scheduled-announcements', mode: 'all' });
    assert.equal(draft.names.length, 4);
    await admin.activate('owner', { draftId: draft.id, confirmed: true });
    assert.equal((await s.service.schedule(s.context('admin-key'), s.input)).status, 'scheduled');
    assert.equal(s.grants.decide('owner', 'albert', 'create-reminder', 'one'), 'approval');
  } finally { s.journal.close(); }
});

test('an invalid list inventory cannot block scheduled-announcement administration', async () => {
  const s = setup();
  try {
    const adapter = new FakeAlexa({
      echo: { devices: [{ serialNumber: 'one', deviceType: 'type-a', accountName: 'Kitchen', online: true, clusterMembers: [] }] },
      lists: [{ listId: 'list-1', listType: 'TASK' }],
    });
    const key = Buffer.alloc(32, 31);
    const personal = new PersonalService(adapter, s.journal, key, undefined, ['one']);
    const speech = new SpeechService(adapter, s.journal, { policy: 'approve', targets: ['one'] }, undefined);
    const admin = new StandingGrantAdmin(s.grants, personal, async () => [{ id: 'albert', name: 'Albert' }], () => s.clock.at, speech);
    const scope = await admin.scope('owner');
    assert.equal(scope.complete.lists, false);
    assert.equal(scope.complete.announcements, true);
    const draft = await admin.preview('owner', { client: 'albert', policy: 'scheduled-announcements', mode: 'all' });
    assert.equal(draft.names.length, 1);
  } finally { s.journal.close(); }
});

test('only the owner can approve or cancel a scheduled request through the admin API', async () => {
  const s = setup();
  const catalog = new CatalogService(new CatalogStore(parseCatalog('{"version":1,"devices":{}}')), s.journal, undefined);
  let base = '';
  const server = createServer((request, response) => { void handler(request, response); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const handler = createAdminHandler({
    baseUrl: base, adapter: s.adapter, catalog, volumeRecovery: s.journal.volumeRecovery, sessionHealth: () => 'usable',
    authenticate: async (request) => request.headers.authorization === 'Bearer owner'
      ? { token: '', clientId: 'admin', scopes: ['admin'], extra: { principal: 'owner' } }
      : request.headers.authorization === 'Bearer other'
        ? { token: '', clientId: 'admin', scopes: ['admin'], extra: { principal: 'other' } } : undefined,
    ownerAccountId: 'owner', scheduledAnnouncements: s.store,
    grantConnections: async () => [{ id: 'albert', name: 'Albert' }],
  });

  const call = (path: string, method: string, body?: unknown, auth = 'owner', origin = base) =>
    fetch(`${base}/admin/api/scheduled-announcements${path}`, {
      method, headers: { authorization: `Bearer ${auth}`, origin, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  try {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const queued = await s.service.schedule(s.context('admin-one-time'), { ...s.input, dueAt: future });
    assert.ok('id' in queued && queued.id);
    assert.equal((await call('', 'GET', undefined, 'other')).status, 403);
    assert.equal((await call('/decision', 'POST', { id: queued.id, approved: true }, 'owner', 'https://other.example')).status, 403);
    assert.equal((await call('/decision', 'POST', { id: queued.id, approved: true })).status, 200);
    assert.equal((await call('/cancel', 'POST', { id: queued.id })).status, 200);
    assert.equal(s.service.status(s.context('admin-one-time')).state, 'cancelled');
    assert.equal((await call('/history', 'GET', undefined, 'other')).status, 403);
    const history = await (await call('/history', 'GET')).json() as {
      requests: Array<{ clientName: string; state: string; playback: string; targets: string[] }>;
    };
    assert.equal(history.requests[0]?.clientName, 'Albert');
    assert.equal(history.requests[0]?.state, 'cancelled');
    assert.equal(history.requests[0]?.playback, 'unconfirmed');
    assert.deepEqual(history.requests[0]?.targets, ['Kitchen']);
    assert.equal(s.adapter.writes.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    s.journal.close();
  }
});

test('MCP scheduling requires mutate scope and cannot self-approve a future announcement', async () => {
  const s = setup();
  const speech = new SpeechService(s.adapter, s.journal, { policy: 'approve', targets: ['*'] }, undefined, () => s.clock.at);
  const server = createHttpServer({
    adapter: s.adapter, sessionHealth: () => 'usable', allowedOrigins: [], resourceMetadataUrl: 'https://example.test/metadata',
    authenticate: async (request) => {
      const token = request.headers.authorization?.replace('Bearer ', '');
      return token ? { token, clientId: 'albert', scopes: token === 'read' ? ['read'] : ['mutate'], extra: { principal: 'owner' } } : undefined;
    },
    speech, scheduledAnnouncements: s.service,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const call = async (token: string, name: string, args: object) => {
    const response = await fetch(url, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await response.json() as { result: { isError?: boolean; content?: Array<{ text: string }> } };
    return { result: body.result, data: body.result.content?.[0]?.text ? JSON.parse(body.result.content[0].text) as { status?: string } : undefined };
  };
  try {
    const input = { ...s.input, operationKey: 'mcp-test-key', approved: true, confirmed: true };
    assert.equal((await call('read', 'schedule_announcement', input)).result.isError, true);
    assert.equal((await call('write', 'schedule_announcement', input)).data?.status, 'pending');
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await s.service.deliver();
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(s.service.status(s.context('mcp-test-key')).state, 'authorization_missing');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    s.journal.close();
  }
});

test('the bridge timer delivers an authorized schedule without a follow-up client call', async () => {
  const s = setup();
  try {
    await grantEverywhere(s);
    s.service.start();
    await s.service.schedule(s.context('timer-test'), s.input);
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(s.adapter.writes.length, 1);
    assert.equal(s.service.status(s.context('timer-test')).state, 'accepted');
  } finally { s.service.close(); s.journal.close(); }
});

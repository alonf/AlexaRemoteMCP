import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import './support/no-network.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { UrgentVolume, urgentSpeechDelay, volumeRecoveryStatus, volumeTargetDigest } from '../src/urgent-volume.js';
import { FakeAlexa } from './support/fake-alexa.js';

function setup(initial = 10) {
  const media: Record<string, unknown> = { 'echo-1': { volume: initial } };
  const clock = { value: new Date('2026-01-01T10:00:00Z') };
  const adapter = new FakeAlexa({
    echo: { devices: [{ accountName: 'Test Echo', serialNumber: 'echo-1', online: true }] },
    media,
    write: (call) => {
      if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
      return { status: 'response_received', body: {} };
    },
  });
  const journal = new SqliteJournal(':memory:');
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.value, async () => {});
  const close = () => { manager.close(); journal.close(); };
  return { media, clock, adapter, journal, manager, close };
}

test('estimated delays are monotonic for all supported speech lengths', () => {
  assert.equal(urgentSpeechDelay('x'), 11_000);
  assert.equal(urgentSpeechDelay('x'.repeat(250)), 42_000);
  for (let length = 1; length < 250; length++) {
    assert.ok(urgentSpeechDelay('x'.repeat(length)) <= urgentSpeechDelay('x'.repeat(length + 1)));
  }
});

test('overlapping urgent speech shares its snapshot and restores after the latest deadline', async () => {
  const s = setup();
  try {
    const first = randomUUID();
    const second = randomUUID();
    const id = await s.manager.prepare('echo-1', 70, first, urgentSpeechDelay('short'));
    assert.ok(id);
    assert.deepEqual(s.manager.beginSpeech([id], first), [id]);
    const same = await s.manager.prepare('echo-1', 70, second, urgentSpeechDelay('a longer message'));
    assert.equal(same, id);
    assert.deepEqual(s.manager.beginSpeech([id], second), [id]);
    s.manager.finishSpeech([id], first, true);
    s.clock.value = new Date('2026-01-01T10:01:00Z');
    await s.manager.reconcile(id);
    assert.equal(s.adapter.writes.length, 1, 'in-flight speech blocks restore');
    s.manager.finishSpeech([id], second, true);
    s.clock.value = new Date('2026-01-01T10:02:00Z');
    await s.manager.reconcile(id);
    assert.deepEqual(s.adapter.writes.map((w) => w.args), [['echo-1', 70], ['echo-1', 10]]);
    assert.equal(s.journal.volumeRecovery.get(id)?.phase, 'restored');
  } finally { s.close(); }
});

test('a later explicit volume request supersedes a pending restore', async () => {
  const s = setup();
  try {
    const op = randomUUID();
    const id = await s.manager.prepare('echo-1', 70, op, 15_000);
    assert.ok(id);
    s.manager.beginSpeech([id], op);
    s.manager.finishSpeech([id], op, true);
    await s.manager.explicitVolume('echo-1', () => s.adapter.setVolume('echo-1', 40));
    s.clock.value = new Date('2026-01-01T10:02:00Z');
    await s.manager.reconcile(id);
    assert.equal(s.journal.volumeRecovery.get(id)?.phase, 'superseded');
    assert.deepEqual(s.adapter.writes.map((w) => w.args), [['echo-1', 70], ['echo-1', 40]]);
  } finally { s.close(); }
});

test('simultaneous prepares on one speaker retain one snapshot and one boost', async () => {
  const s = setup();
  try {
    const first = randomUUID();
    const second = randomUUID();
    const [a, b] = await Promise.all([
      s.manager.prepare('echo-1', 70, first, 15_000),
      s.manager.prepare('echo-1', 70, second, 20_000),
    ]);
    assert.ok(a);
    assert.equal(a, b);
    assert.equal(s.adapter.writes.length, 1);
    assert.equal(s.journal.volumeRecovery.get(a)?.original, 10);
    assert.equal(s.journal.volumeRecovery.speeches(a).length, 2);
  } finally { s.close(); }
});

test('changed or unreadable volume is never overwritten by recovery', async () => {
  const s = setup();
  try {
    const op = randomUUID();
    const id = await s.manager.prepare('echo-1', 70, op, 15_000);
    assert.ok(id);
    s.manager.beginSpeech([id], op);
    s.manager.finishSpeech([id], op, true);
    s.clock.value = new Date('2026-01-01T10:02:00Z');
    s.media['echo-1'] = {};
    await s.manager.reconcile(id);
    assert.equal(s.journal.volumeRecovery.get(id)?.phase, 'boost_accepted');
    s.media['echo-1'] = { volume: 40 };
    await s.manager.reconcile(id);
    assert.equal(s.journal.volumeRecovery.get(id)?.phase, 'conflict');
    assert.equal(s.adapter.writes.length, 1);
  } finally { s.close(); }
});

test('recovery quarantines incomplete boost and restore dispatches on startup', () => {
  const s = setup();
  try {
    const boost = s.journal.volumeRecovery.create({ operationId: randomUUID(), targetDigest: volumeTargetDigest('echo-1'), original: 10, boost: 70 });
    const restore = s.journal.volumeRecovery.create({ operationId: randomUUID(), targetDigest: volumeTargetDigest('echo-2'), original: 20, boost: 70 });
    assert.ok(boost && restore);
    s.journal.volumeRecovery.transition(boost.id, 'prepared', 'boost_dispatched');
    s.journal.volumeRecovery.transition(restore.id, 'prepared', 'restore_dispatched');
    s.manager.start();
    assert.equal(s.journal.volumeRecovery.get(boost.id)?.phase, 'boost_unknown');
    assert.equal(s.journal.volumeRecovery.get(restore.id)?.phase, 'restore_unknown');
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.close(); }
});

test('unreadable and already-loud speakers do not receive a boost', async () => {
  const s = setup(80);
  try {
    assert.equal(await s.manager.prepare('echo-1', 70, randomUUID(), 15_000), undefined);
    s.media['echo-1'] = {};
    assert.equal(await s.manager.prepare('echo-1', 70, randomUUID(), 15_000), undefined);
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.close(); }
});

test('urgent volume rechecks Master Disabled after the asynchronous level read and before boosting', async () => {
  const s = setup();
  let enabled = true;
  const read = s.adapter.mediaVolume.bind(s.adapter);
  s.adapter.mediaVolume = async (serial) => {
    const result = await read(serial);
    enabled = false;
    return result;
  };
  try {
    const id = await s.manager.prepare('echo-1', 70, randomUUID(), 15_000, () => enabled);
    assert.equal(id, undefined);
    assert.equal(s.adapter.writes.length, 0);
  } finally { s.close(); }
});

test('a settled pending restore survives restart and respects its deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'urgent-recovery-'));
  const path = join(dir, 'journal.sqlite');
  const media: Record<string, unknown> = { 'echo-1': { volume: 10 } };
  const clock = { value: new Date('2026-01-01T10:00:00Z') };
  const adapter = new FakeAlexa({
    echo: { devices: [{ serialNumber: 'echo-1', accountName: 'Test Echo', online: true }] },
    media,
    write: (call) => {
      if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
      return { status: 'response_received', body: {} };
    },
  });
  let first = new SqliteJournal(path);
  let manager = new UrgentVolume(adapter, first.volumeRecovery, { canRestore: () => true }, () => clock.value, async () => {});
  try {
    const operationId = randomUUID();
    const id = await manager.prepare('echo-1', 70, operationId, 20_000);
    assert.ok(id);
    manager.beginSpeech([id], operationId);
    manager.finishSpeech([id], operationId, true);
    manager.close();
    first.close();
    first = new SqliteJournal(path);
    manager = new UrgentVolume(adapter, first.volumeRecovery, { canRestore: () => true }, () => clock.value, async () => {});
    manager.start();
    await manager.reconcile(id);
    assert.equal(adapter.writes.length, 1);
    clock.value = new Date('2026-01-01T10:00:21Z');
    await manager.reconcile(id);
    assert.equal(first.volumeRecovery.get(id)?.phase, 'restored');
    assert.deepEqual(adapter.writes.map((w) => w.args), [['echo-1', 70], ['echo-1', 10]]);
  } finally { manager.close(); first.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('owner policy blocks recovery until permitted', async () => {
  const s = setup();
  try {
    const op = randomUUID();
    const id = await s.manager.prepare('echo-1', 70, op, 15_000);
    assert.ok(id);
    s.manager.beginSpeech([id], op);
    s.manager.finishSpeech([id], op, true);
    s.clock.value = new Date('2026-01-01T10:02:00Z');
    const blocked = new UrgentVolume(s.adapter, s.journal.volumeRecovery, { canRestore: () => false }, () => s.clock.value, async () => {});
    try { await blocked.reconcile(id); } finally { blocked.close(); }
    assert.equal(s.adapter.writes.length, 1);
    assert.equal(s.journal.volumeRecovery.get(id)?.phase, 'boost_accepted');
  } finally { s.close(); }
});

test('one unavailable speaker does not block another speaker from restoring', async () => {
  const media: Record<string, unknown> = { a: { volume: 10 }, b: { volume: 20 } };
  const adapter = new FakeAlexa({
    echo: { devices: [
      { serialNumber: 'a', accountName: 'A', online: true },
      { serialNumber: 'b', accountName: 'B', online: true },
    ] },
    media,
    write: (call) => {
      if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
      return { status: 'response_received', body: {} };
    },
  });
  const journal = new SqliteJournal(':memory:');
  const clock = { value: new Date('2026-01-01T10:00:00Z') };
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.value, async () => {});
  try {
    const op = randomUUID();
    const ids = await Promise.all(['a', 'b'].map((serial) => manager.prepare(serial, 70, op, 15_000)));
    assert.ok(ids[0] && ids[1]);
    manager.beginSpeech([ids[0], ids[1]], op);
    manager.finishSpeech([ids[0], ids[1]], op, true);
    clock.value = new Date('2026-01-01T10:01:00Z');
    media.b = {};
    await manager.reconcile(ids[1]);
    await manager.reconcile(ids[0]);
    assert.equal(journal.volumeRecovery.get(ids[0])?.phase, 'restored');
    assert.equal(journal.volumeRecovery.get(ids[1])?.phase, 'boost_accepted');
    assert.deepEqual(media.a, { volume: 10 });
  } finally { manager.close(); journal.close(); }
});

test('a failed restore marker prevents the restore write', async () => {
  const s = setup();
  try {
    const op = randomUUID();
    const id = await s.manager.prepare('echo-1', 70, op, 15_000);
    assert.ok(id);
    s.manager.beginSpeech([id], op);
    s.manager.finishSpeech([id], op, true);
    s.clock.value = new Date('2026-01-01T10:01:00Z');
    const transition = s.journal.volumeRecovery.transition.bind(s.journal.volumeRecovery);
    s.journal.volumeRecovery.transition = (recordId, from, to, at) => {
      if (to === 'restore_dispatched') throw new Error('disk failure');
      return transition(recordId, from, to, at);
    };
    await s.manager.reconcile(id);
    assert.equal(s.adapter.writes.length, 1);
    assert.equal(s.journal.volumeRecovery.get(id)?.phase, 'boost_accepted');
  } finally { s.close(); }
});

test('a late boost callback does not trigger a retry or unsafe restoration', async () => {
  let finish: ((value: { status: 'response_received'; body: object }) => void) | undefined;
  const adapter = new FakeAlexa({
    echo: { devices: [{ serialNumber: 'echo-1', accountName: 'Test Echo', online: true }] },
    media: { 'echo-1': { volume: 10 } },
    write: () => new Promise((resolve) => { finish = resolve; }),
  });
  const journal = new SqliteJournal(':memory:');
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
  try {
    const operationId = randomUUID();
    const result = await manager.prepare('echo-1', 70, operationId, 15_000);
    assert.ok(result);
    const record = journal.volumeRecovery.list()[0];
    assert.ok(record);
    assert.equal(record.phase, 'boost_unknown');
    assert.deepEqual(manager.beginSpeech([result], operationId), [result]);
    manager.finishSpeech([result], operationId, true);
    assert.equal(journal.volumeRecovery.speeches(result)[0]?.state, 'settled');
    assert.ok(journal.volumeRecovery.get(result)?.deadline);
    finish?.({ status: 'response_received', body: {} });
    await manager.reconcile(record.id);
    assert.equal(adapter.writes.length, 1);
    assert.equal(journal.volumeRecovery.get(record.id)?.phase, 'boost_unknown');
  } finally { manager.close(); journal.close(); }
});

test('an uncertain restore is never resent, even after restart recovery', async () => {
  const media: Record<string, unknown> = { 'echo-1': { volume: 10 } };
  const clock = { value: new Date('2026-01-01T10:00:00Z') };
  const adapter = new FakeAlexa({
    echo: { devices: [{ serialNumber: 'echo-1', accountName: 'Test Echo', online: true }] },
    media,
    write: (call) => {
      if (call.method === 'setVolume' && call.args[1] === 70) {
        media['echo-1'] = { volume: 70 };
        return { status: 'response_received', body: {} };
      }
      return { status: 'unknown' };
    },
  });
  const journal = new SqliteJournal(':memory:');
  let manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.value, async () => {});
  try {
    const operationId = randomUUID();
    const id = await manager.prepare('echo-1', 70, operationId, 15_000);
    assert.ok(id);
    manager.beginSpeech([id], operationId);
    manager.finishSpeech([id], operationId, true);
    clock.value = new Date('2026-01-01T10:01:00Z');
    await manager.reconcile(id);
    assert.equal(journal.volumeRecovery.get(id)?.phase, 'restore_unknown');
    manager.close();
    manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.value, async () => {});
    manager.start();
    await manager.reconcile(id);
    assert.equal(adapter.writes.length, 2);
  } finally { manager.close(); journal.close(); }
});

test('boost status distinguishes a refusal from an accepted write without observed readback', async () => {
  for (const result of ['failed', 'accepted'] as const) {
    const adapter = new FakeAlexa({
      echo: { devices: [{ serialNumber: 'echo-1', accountName: 'Test Echo', online: true }] },
      media: { 'echo-1': { volume: 10 } },
      write: () => ({ status: 'response_received', body: result === 'failed' ? { success: false } : {} }),
    });
    const journal = new SqliteJournal(':memory:');
    let manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
    try {
      const operationId = randomUUID();
      const id = await manager.prepare('echo-1', 70, operationId, 15_000);
      assert.ok(id);
      assert.deepEqual(manager.beginSpeech([id], operationId), [id]);
      manager.finishSpeech([id], operationId, true);
      assert.equal(journal.volumeRecovery.speeches(id)[0]?.state, 'settled');
      assert.ok(journal.volumeRecovery.get(id)?.deadline);
      assert.equal(volumeRecoveryStatus(journal.volumeRecovery)[0]?.boost, result);
      manager.close();
      manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, undefined, async () => {});
      manager.start();
      assert.equal(volumeRecoveryStatus(journal.volumeRecovery)[0]?.boost, result);
      assert.equal(adapter.writes.length, 1);
    } finally { manager.close(); journal.close(); }
  }
});

test('a refused restore is reported as failed without automatic replay', async () => {
  const media: Record<string, unknown> = { 'echo-1': { volume: 10 } };
  const clock = { value: new Date('2026-01-01T10:00:00Z') };
  const adapter = new FakeAlexa({
    echo: { devices: [{ serialNumber: 'echo-1', accountName: 'Test Echo', online: true }] },
    media,
    write: (call) => {
      if (call.args[1] === 70) {
        media['echo-1'] = { volume: 70 };
        return { status: 'response_received', body: {} };
      }
      return { status: 'response_received', body: { success: false } };
    },
  });
  const journal = new SqliteJournal(':memory:');
  const manager = new UrgentVolume(adapter, journal.volumeRecovery, { canRestore: () => true }, () => clock.value, async () => {});
  try {
    const operation = randomUUID();
    const id = await manager.prepare('echo-1', 70, operation, 15_000);
    assert.ok(id);
    manager.beginSpeech([id], operation);
    manager.finishSpeech([id], operation, true);
    clock.value = new Date('2026-01-01T10:01:00Z');
    await manager.reconcile(id);
    await manager.reconcile(id);
    assert.equal(volumeRecoveryStatus(journal.volumeRecovery)[0]?.restore, 'failed');
    assert.equal(adapter.writes.length, 2);
  } finally { manager.close(); journal.close(); }
});

test('retention expires completed records but never deletes conflicts or unresolved work', () => {
  const journal = new SqliteJournal(':memory:');
  const old = new Date('2026-01-01T00:00:00Z');
  const now = new Date('2026-03-01T00:00:00Z');
  const make = (serial: string) => {
    const operationId = randomUUID();
    const record = journal.volumeRecovery.create({ operationId, targetDigest: volumeTargetDigest(serial), original: 10, boost: 70 }, old);
    assert.ok(record);
    assert.equal(journal.volumeRecovery.reserveSpeech(record.id, operationId, 15_000), true);
    return record;
  };
  const restored = make('restored');
  const conflict = make('conflict');
  const unknown = make('unknown');
  journal.volumeRecovery.transition(restored.id, 'prepared', 'restored', old);
  journal.volumeRecovery.transition(conflict.id, 'prepared', 'conflict', old);
  journal.volumeRecovery.transition(unknown.id, 'prepared', 'boost_unknown', old);
  const manager = new UrgentVolume(new FakeAlexa(), journal.volumeRecovery, { canRestore: () => true }, () => now, async () => {});
  try {
    manager.start();
    assert.equal(journal.volumeRecovery.get(restored.id), undefined);
    assert.deepEqual(journal.volumeRecovery.speeches(restored.id), []);
    assert.ok(journal.volumeRecovery.get(conflict.id));
    assert.ok(journal.volumeRecovery.get(unknown.id));
  } finally { manager.close(); journal.close(); }
});

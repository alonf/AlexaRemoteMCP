import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { journaledDispatch } from '../src/journal.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { createHash, randomUUID } from 'node:crypto';

const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  return { path: join(dir, 'j.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

test('the record exists before dispatch and is completed after', async () => {
  const j = new SqliteJournal(':memory:');
  let seenDuringDispatch: unknown;
  const result = await journaledDispatch(j, 'control', { v: 1 }, ['t1'], async () => {
    seenDuringDispatch = (await j.read())[0];
    return { status: 'accepted' };
  });
  assert.equal((seenDuringDispatch as { outcome?: unknown }).outcome, undefined);
  const [record] = await j.read();
  assert.equal(record?.operationId, result.operationId);
  assert.deepEqual(record?.outcome, { status: 'accepted' });
  assert.deepEqual(record?.targets, ['t1']);
  j.close();
});

test('a failed journal write means nothing is dispatched', async () => {
  const j = new SqliteJournal(':memory:');
  j.close();
  let dispatched = false;
  const result = await journaledDispatch(j, 'control', {}, ['t1'], async () => {
    dispatched = true;
    return { status: 'accepted' };
  });
  assert.equal(dispatched, false);
  assert.deepEqual(result.outcome, { status: 'not_dispatched' });
});

test('a dispatch that throws is recorded unknown', async () => {
  const j = new SqliteJournal(':memory:');
  const result = await journaledDispatch(j, 'control', {}, ['t1'], async () => { throw new Error('boom'); });
  assert.deepEqual(result.outcome, { status: 'unknown' });
  assert.deepEqual((await j.read())[0]?.outcome, { status: 'unknown' });
  j.close();
});

test('records survive reopen and an outcome is written only once', async () => {
  const { path, cleanup } = tempDb();
  try {
    const a = new SqliteJournal(path);
    const done = await a.begin('control', {}, ['t1']);
    await a.end(done.operationId, { status: 'verified' });
    await a.end(done.operationId, { status: 'failed' } as never);
    await a.begin('control', {}, ['t2']);
    a.close();
    const b = new SqliteJournal(path);
    const records = await b.recover();
    assert.equal(records.length, 2);
    assert.deepEqual(records[0]?.outcome, { status: 'verified' });
    assert.deepEqual(records[1]?.outcome, { status: 'unknown' });
    b.close();
  } finally { cleanup(); }
});

test('volume snapshots are durable, private, unique per target and keep the latest deadline', () => {
  const { path, cleanup } = tempDb();
  const targetDigest = createHash('sha256').update('private-serial').digest('hex').slice(0, 32);
  const operationId = randomUUID();
  try {
    const j = new SqliteJournal(path);
    const snapshot = j.volumeRecovery.create({ operationId, targetDigest, original: 10, boost: 70 }, new Date('2026-01-01T10:00:00Z'));
    assert.ok(snapshot);
    assert.equal(j.volumeRecovery.create({ operationId: randomUUID(), targetDigest, original: 70, boost: 80 }), undefined);
    assert.equal(j.volumeRecovery.transition(snapshot.id, 'prepared', 'boost_dispatched'), true);
    assert.equal(j.volumeRecovery.transition(snapshot.id, 'prepared', 'boost_dispatched'), false);
    assert.equal(j.volumeRecovery.extendDeadline(snapshot.id, new Date('2026-01-01T10:01:00Z')), true);
    assert.equal(j.volumeRecovery.extendDeadline(snapshot.id, new Date('2026-01-01T10:00:30Z')), true);
    j.close();

    const reopened = new SqliteJournal(path);
    const saved = reopened.volumeRecovery.activeFor(targetDigest);
    assert.equal(saved?.original, 10);
    assert.equal(saved?.boost, 70);
    assert.equal(saved?.phase, 'boost_dispatched');
    assert.equal(saved?.deadline, '2026-01-01T10:01:00.000Z');
    assert.doesNotMatch(JSON.stringify(reopened.volumeRecovery.list()), /private-serial|private phrase|cookie/);
    assert.doesNotMatch(readFileSync(path).toString('utf8'), /private-serial|private phrase|cookie/);
    assert.equal(reopened.volumeRecovery.transition(snapshot.id, 'boost_dispatched', 'superseded'), true);
    assert.equal(reopened.volumeRecovery.activeFor(targetDigest), undefined);
    assert.ok(reopened.volumeRecovery.create({ operationId: randomUUID(), targetDigest, original: 20, boost: 70 }));
    reopened.close();
  } finally { cleanup(); }
});

test('overlapping speech reservations persist individually and extend deadlines after late callbacks', () => {
  const { path, cleanup } = tempDb();
  try {
    const j = new SqliteJournal(path);
    const targetDigest = 'a'.repeat(32);
    const snapshot = j.volumeRecovery.create({ operationId: randomUUID(), targetDigest, original: 10, boost: 70 });
    assert.ok(snapshot);
    const first = randomUUID();
    const second = randomUUID();
    assert.equal(j.volumeRecovery.reserveSpeech(snapshot.id, first, 20_000), true);
    assert.equal(j.volumeRecovery.reserveSpeech(snapshot.id, first, 20_000), false);
    assert.equal(j.volumeRecovery.reserveSpeech(snapshot.id, second, 30_000), true);
    assert.equal(j.volumeRecovery.beginSpeech(snapshot.id, first, new Date('2026-01-01T10:00:00Z')), true);
    assert.equal(j.volumeRecovery.beginSpeech(snapshot.id, second, new Date('2026-01-01T10:00:05Z')), true);
    assert.equal(j.volumeRecovery.settleSpeech(snapshot.id, first, new Date('2026-01-01T10:00:40Z')), true);
    assert.equal(j.volumeRecovery.get(snapshot.id)?.deadline, '2026-01-01T10:01:00.000Z');
    j.close();
    const reopened = new SqliteJournal(path);
    assert.deepEqual(reopened.volumeRecovery.speeches(snapshot.id).map((s) => s.state).sort(), ['inflight', 'settled']);
    assert.equal(reopened.volumeRecovery.settleSpeech(snapshot.id, first), false);
    assert.equal(reopened.volumeRecovery.settleSpeech(snapshot.id, second, new Date('2026-01-01T10:00:50Z')), true);
    assert.equal(reopened.volumeRecovery.get(snapshot.id)?.deadline, '2026-01-01T10:01:20.000Z');
    reopened.close();
  } finally { cleanup(); }
});

test('invalid or failed snapshot persistence cannot be treated as a saved recovery', () => {
  const j = new SqliteJournal(':memory:');
  const operationId = randomUUID();
  assert.throws(() => j.volumeRecovery.create({ operationId, targetDigest: 'private-serial', original: 10, boost: 70 }));
  assert.throws(() => j.volumeRecovery.create({ operationId, targetDigest: 'a'.repeat(32), original: 70, boost: 10 }));
  j.close();
  assert.throws(() => j.volumeRecovery.create({ operationId, targetDigest: 'a'.repeat(32), original: 10, boost: 70 }));
});

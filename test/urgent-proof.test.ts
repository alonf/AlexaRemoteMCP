import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import './support/no-network.js';
import { runUrgentProof, urgentProofTemplates } from '../src/urgent-proof.js';
import { runUrgentProofRecovery, urgentProofRecoveryTemplates } from '../src/urgent-proof-recovery.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { FakeAlexa } from './support/fake-alexa.js';

async function setup(scenario: 'short' | 'long' | 'conflict') {
  const dir = await mkdtemp(join(tmpdir(), 'urgent-proof-'));
  const approvalFile = join(dir, 'approvals.json');
  const target = 'Synthetic Echo';
  const runId = randomUUID();
  const templates = urgentProofTemplates(target, scenario, runId);
  assert.ok(templates);
  const approvals = templates.map((item) => ({ ...item, notBefore: '2026-01-01T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z' }));
  const media: Record<string, unknown> = { 'synthetic-serial': { volume: 10 } };
  const clock = { at: new Date('2026-01-01T10:00:00Z') };
  const adapter = new FakeAlexa({
    echo: { devices: [{ serialNumber: 'synthetic-serial', accountName: target, online: true }] },
    media,
    write: (call) => {
      if (call.method === 'setVolume') media[String(call.args[0])] = { volume: call.args[1] };
      return { status: 'response_received', body: {} };
    },
  });
  let connections = 0;
  const output: string[] = [];
  const input = {
    target, scenario, runId, approvalFile,
    connect: async () => { connections++; return { adapter }; },
    print: (text: string) => output.push(text),
    now: () => clock.at,
    settle: async () => {},
    wait: async (ms: number, manager: import('../src/urgent-volume.js').UrgentVolume, journal: import('../src/sqlite-journal.js').SqliteJournal) => {
      if (scenario === 'conflict') media['synthetic-serial'] = { volume: 30 };
      clock.at = new Date(clock.at.getTime() + ms);
      const record = journal.volumeRecovery.list().find((item) => item.active);
      if (record) await manager.reconcile(record.id);
    },
  };
  return { dir, approvalFile, approvals, input, adapter, media, clock, output, connections: () => connections };
}

test('local proof templates require separate exact action approvals', async () => {
  const s = await setup('short');
  try {
    assert.equal(urgentProofTemplates(s.input.target, 'constructor', s.input.runId), undefined);
    await writeFile(s.approvalFile, JSON.stringify(s.approvals.filter((item) => item.probe !== 'urgent-proof-restore')));
    assert.equal(await runUrgentProof(s.input), 2);
    assert.equal(s.connections(), 0);
    assert.equal(s.adapter.calls.length, 0);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('local proof runs each approved action once and refuses reuse of a run id', async () => {
  const s = await setup('short');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    assert.equal(await runUrgentProof(s.input), 0);
    assert.deepEqual(s.adapter.writes.map((call) => call.method), ['setVolume', 'speak', 'setVolume']);
    assert.deepEqual(s.media['synthetic-serial'], { volume: 10 });
    assert.doesNotMatch(s.output.join(' '), /Synthetic Echo|synthetic-serial|This is a short/);
    assert.notEqual(await runUrgentProof(s.input), 0);
    assert.equal(s.connections(), 1);
    assert.equal(s.adapter.writes.length, 3);
    assert.deepEqual(JSON.parse(s.output.at(-1) ?? ''), { status: 'not_dispatched', reason: 'run_already_used' });
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('local proof reports a sanitized connection failure before dispatch', async () => {
  const s = await setup('conflict');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    const result = await runUrgentProof({ ...s.input, connect: async () => { throw new Error('private credential data'); } });
    assert.equal(result, 2);
    assert.deepEqual(JSON.parse(s.output.at(-1) ?? ''), { status: 'not_dispatched', reason: 'runner_error', stage: 'session_connection' });
    assert.doesNotMatch(s.output.join(' '), /private credential data|Synthetic Echo|synthetic-serial/);
    assert.equal(s.adapter.writes.length, 0);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('local proof refuses an initial volume other than 1 without a write', async () => {
  const s = await setup('conflict');
  try {
    s.media['synthetic-serial'] = { volume: 20 };
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    assert.equal(await runUrgentProof(s.input), 2);
    assert.deepEqual(JSON.parse(s.output.at(-1) ?? ''), { status: 'not_dispatched', reason: 'initial_volume_not_1' });
    assert.equal(s.adapter.writes.length, 0);
    assert.equal(await runUrgentProof(s.input), 2);
    assert.deepEqual(JSON.parse(s.output.at(-1) ?? ''), { status: 'not_dispatched', reason: 'run_already_used' });
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('local proof distinguishes an unavailable initial volume from a different level', async () => {
  const s = await setup('conflict');
  try {
    s.media['synthetic-serial'] = {};
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    assert.equal(await runUrgentProof(s.input), 2);
    assert.deepEqual(JSON.parse(s.output.at(-1) ?? ''), { status: 'not_dispatched', reason: 'initial_volume_unavailable' });
    assert.equal(s.adapter.writes.length, 0);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('local conflict proof does not overwrite the manual change', async () => {
  const s = await setup('conflict');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    assert.equal(await runUrgentProof(s.input), 0);
    assert.deepEqual(s.adapter.writes.map((call) => call.method), ['setVolume', 'speak']);
    assert.deepEqual(s.media['synthetic-serial'], { volume: 30 });
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('long and conflict proofs send the same announcement request', async () => {
  const long = await setup('long');
  const conflict = await setup('conflict');
  try {
    await writeFile(long.approvalFile, JSON.stringify(long.approvals));
    await writeFile(conflict.approvalFile, JSON.stringify(conflict.approvals));
    assert.equal(await runUrgentProof(long.input), 0);
    assert.equal(await runUrgentProof(conflict.input), 0);
    const longSpeech = long.adapter.writes.find((call) => call.method === 'speak');
    const conflictSpeech = conflict.adapter.writes.find((call) => call.method === 'speak');
    assert.ok(longSpeech);
    assert.ok(conflictSpeech);
    assert.deepEqual(conflictSpeech.args, longSpeech.args);
  } finally {
    await rm(long.dir, { recursive: true, force: true });
    await rm(conflict.dir, { recursive: true, force: true });
  }
});

test('a known unsent announcement still waits for the approved restore', async () => {
  const s = await setup('short');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    s.adapter.speak = async () => ({ status: 'rate_limited' });
    assert.equal(await runUrgentProof(s.input), 1);
    assert.deepEqual(s.adapter.writes.map((call) => call.args[1]), [70, 10]);
    assert.deepEqual(s.media['synthetic-serial'], { volume: 10 });
    const result = JSON.parse(s.output.at(-1) ?? '') as { speech: string; recovery: Array<{ restore: string }>; speechDiagnostics: unknown };
    assert.equal(result.speech, 'not_dispatched');
    assert.equal(result.recovery[0]?.restore, 'observed');
    assert.deepEqual(result.speechDiagnostics, { gate: 'invoked', transport: 'rate_limited', httpStatus: 429, retryAfterMs: null });
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('conflict proof restores an observed boost when speech was refused and no manual change occurred', async () => {
  const s = await setup('conflict');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    s.adapter.speak = async () => ({ status: 'rate_limited', retryAfterMs: 120_000 });
    s.input.wait = async (ms, manager, journal) => {
      s.clock.at = new Date(s.clock.at.getTime() + ms);
      const record = journal.volumeRecovery.list().find((item) => item.active);
      if (record) await manager.reconcile(record.id);
    };
    assert.equal(await runUrgentProof(s.input), 1);
    assert.deepEqual(s.adapter.writes.map((call) => call.args[1]), [70, 10]);
    const result = JSON.parse(s.output.at(-1) ?? '') as { recovery: Array<{ restore: string }>; speechDiagnostics: unknown };
    assert.equal(result.recovery[0]?.restore, 'observed');
    assert.deepEqual(result.speechDiagnostics, { gate: 'invoked', transport: 'rate_limited', httpStatus: 429, retryAfterMs: 120_000 });
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('an uncertain announcement leaves recovery unresolved without an automatic restore', async () => {
  const s = await setup('short');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    s.adapter.speak = async () => ({ status: 'unknown' });
    s.input.wait = async () => { throw new Error('must not wait for uncertain speech'); };
    assert.equal(await runUrgentProof(s.input), 1);
    assert.deepEqual(s.adapter.writes.map((call) => call.args[1]), [70]);
    const result = JSON.parse(s.output.at(-1) ?? '') as { speech: string; recovery: Array<{ restore: string; speechUnresolved: boolean }>; speechDiagnostics: unknown };
    assert.equal(result.speech, 'unknown');
    assert.equal(result.recovery[0]?.restore, 'pending');
    assert.equal(result.recovery[0]?.speechUnresolved, true);
    assert.deepEqual(result.speechDiagnostics, { gate: 'invoked', transport: 'unknown' });
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('approval expiry after the boost prevents later speech and restore calls', async () => {
  const s = await setup('short');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    const original = s.adapter.setVolume.bind(s.adapter);
    s.adapter.setVolume = async (serial, level) => {
      const result = await original(serial, level);
      s.clock.at = new Date('2026-01-03T00:00:00Z');
      return result;
    };
    assert.notEqual(await runUrgentProof(s.input), 0);
    assert.deepEqual(s.adapter.writes.map((call) => call.method), ['setVolume']);
    assert.deepEqual(s.media['synthetic-serial'], { volume: 70 });
    s.clock.at = new Date('2026-01-01T10:00:00Z');
    const runId = randomUUID();
    const next = urgentProofTemplates(s.input.target, 'short', runId);
    assert.ok(next);
    await writeFile(s.approvalFile, JSON.stringify(next.map((item) => ({ ...item, notBefore: '2026-01-01T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z' }))));
    assert.equal(await runUrgentProof({ ...s.input, runId }), 2);
    assert.equal(s.connections(), 1);
    assert.match(s.output.at(-1) ?? '', /unresolved_previous_recovery/);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('expired recovery approval cannot dispatch an automatic restore', async () => {
  const s = await setup('short');
  try {
    await writeFile(s.approvalFile, JSON.stringify(s.approvals));
    const wait = s.input.wait;
    s.input.wait = async (ms, manager, journal) => {
      s.clock.at = new Date('2026-01-03T00:00:00Z');
      await wait(ms, manager, journal);
    };
    assert.notEqual(await runUrgentProof(s.input), 0);
    assert.deepEqual(s.adapter.writes.map((call) => call.method), ['setVolume', 'speak']);
    assert.deepEqual(s.media['synthetic-serial'], { volume: 70 });
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

async function setupRecovery(uncertain = false) {
  const s = await setup('short');
  await writeFile(s.approvalFile, JSON.stringify(s.approvals));
  s.adapter.speak = async () => ({ status: uncertain ? 'unknown' : 'not_dispatched' });
  s.input.wait = async () => {};
  await runUrgentProof(s.input);
  const result = JSON.parse(s.output.at(-1) ?? '') as { recovery: Array<{ id: string }> };
  const recoveryId = result.recovery[0]?.id;
  assert.ok(recoveryId);
  s.clock.at = new Date(s.clock.at.getTime() + 60_000);
  const checkId = randomUUID();
  const templates = urgentProofRecoveryTemplates(s.input.target, recoveryId, checkId);
  assert.ok(templates);
  const approvals = templates.map((item) => ({ ...item, notBefore: '2026-01-01T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z' }));
  await writeFile(s.approvalFile, JSON.stringify(approvals));
  const input = {
    target: s.input.target, recoveryId, checkId, approvalFile: s.approvalFile,
    connect: s.input.connect, print: s.input.print, now: s.input.now,
  };
  return { ...s, inputRecovery: input, recoveryId, recoveryApprovals: approvals };
}

test('approved recovery check records a conflict without changing speaker volume', async () => {
  const s = await setupRecovery();
  try {
    s.media['synthetic-serial'] = { volume: 10 };
    assert.equal(await runUrgentProofRecovery(s.inputRecovery), 0);
    assert.deepEqual(JSON.parse(s.output.at(-1) ?? ''), { status: 'conflict_recorded', volumeWrite: false });
    assert.deepEqual(s.adapter.writes.map((call) => call.args[1]), [70]);
    const journal = new SqliteJournal(join(s.dir, 'urgent-proof.sqlite'));
    try { assert.equal(journal.volumeRecovery.get(s.recoveryId)?.phase, 'conflict'); } finally { journal.close(); }
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

for (const [condition, volume, reason] of [
  ['matching boost', { volume: 70 }, 'volume_matches_boost'],
  ['unavailable volume', {}, 'volume_unavailable'],
] as const) {
  test(`recovery check preserves the record for ${condition}`, async () => {
    const s = await setupRecovery();
    try {
      s.media['synthetic-serial'] = volume;
      assert.equal(await runUrgentProofRecovery(s.inputRecovery), 2);
      assert.deepEqual(JSON.parse(s.output.at(-1) ?? ''), { status: 'unchanged', reason });
      assert.equal(await runUrgentProofRecovery(s.inputRecovery), 2);
      assert.equal(JSON.parse(s.output.at(-1) ?? '').reason, 'check_already_used');
      const journal = new SqliteJournal(join(s.dir, 'urgent-proof.sqlite'));
      try { assert.equal(journal.volumeRecovery.get(s.recoveryId)?.phase, 'boost_accepted'); } finally { journal.close(); }
      assert.equal(s.adapter.writes.length, 1);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });
}

test('recovery check refuses unresolved speech or missing conflict approval before connecting', async () => {
  const s = await setupRecovery(true);
  try {
    assert.equal(await runUrgentProofRecovery(s.inputRecovery), 2);
    assert.equal(JSON.parse(s.output.at(-1) ?? '').reason, 'recovery_not_eligible');
    assert.equal(s.connections(), 1);
    await writeFile(s.approvalFile, JSON.stringify(s.recoveryApprovals.filter((item) => item.probe !== 'urgent-proof-recovery-conflict')));
    assert.equal(await runUrgentProofRecovery(s.inputRecovery), 2);
    assert.equal(JSON.parse(s.output.at(-1) ?? '').reason, 'conflict_approval_unavailable');
    assert.equal(s.connections(), 1);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('recovery check does not mark a conflict after approval expires', async () => {
  const s = await setupRecovery();
  try {
    s.media['synthetic-serial'] = { volume: 10 };
    const read = s.adapter.mediaVolume.bind(s.adapter);
    s.adapter.mediaVolume = async (serial) => {
      const result = await read(serial);
      s.clock.at = new Date('2026-01-03T00:00:00Z');
      return result;
    };
    assert.equal(await runUrgentProofRecovery(s.inputRecovery), 2);
    assert.equal(JSON.parse(s.output.at(-1) ?? '').reason, 'conflict_approval_unavailable');
    const journal = new SqliteJournal(join(s.dir, 'urgent-proof.sqlite'));
    try { assert.equal(journal.volumeRecovery.get(s.recoveryId)?.phase, 'boost_accepted'); } finally { journal.close(); }
    assert.equal(s.adapter.writes.length, 1);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('a concurrent speech reservation prevents recording a conflict', async () => {
  const s = await setupRecovery();
  try {
    s.media['synthetic-serial'] = { volume: 10 };
    const read = s.adapter.mediaVolume.bind(s.adapter);
    s.adapter.mediaVolume = async (serial) => {
      const result = await read(serial);
      const journal = new SqliteJournal(join(s.dir, 'urgent-proof.sqlite'));
      try { assert.equal(journal.volumeRecovery.reserveSpeech(s.recoveryId, randomUUID(), 1000), true); } finally { journal.close(); }
      return result;
    };
    assert.equal(await runUrgentProofRecovery(s.inputRecovery), 2);
    assert.equal(JSON.parse(s.output.at(-1) ?? '').reason, 'recovery_changed');
    const journal = new SqliteJournal(join(s.dir, 'urgent-proof.sqlite'));
    try { assert.equal(journal.volumeRecovery.get(s.recoveryId)?.phase, 'boost_accepted'); } finally { journal.close(); }
    assert.equal(s.adapter.writes.length, 1);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

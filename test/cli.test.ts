import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCli, type CliDeps } from '../src/cli.js';
import { hashArguments, Journal } from '../src/journal.js';
import { SessionManager } from '../src/session-manager.js';

const NOW = new Date('2026-01-01T12:00:00Z');

async function setup(approvals: Array<{ probe: string; targets: string[]; args: unknown }>, playerInfo?: unknown, followVolume = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-test-'));
  const approvalFile = path.join(dir, 'approvals.json');
  await fs.writeFile(approvalFile, JSON.stringify(approvals.map((a) => ({
    probe: a.probe, targets: a.targets, argumentsHash: hashArguments(a.args),
    notBefore: '2026-01-01T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z',
  }))));
  const out: string[] = [];
  let connects = 0;
  let started = 0;
  const calls: string[] = [];
  const deps: CliDeps = {
    approvalFile,
    journal: new Journal(path.join(dir, 'journal.jsonl')),
    snapshots: { load: async () => null, save: async () => undefined },
    manager: new SessionManager({ load: async () => null, save: async () => undefined, remove: async () => undefined }, {
      initialize: async () => ({}), refresh: async () => ({}),
    }),
    loginSetup: { start: async () => { started++; throw new Error('x'); } } as never,
    connect: async () => {
      connects++;
      return {
        adapter: {
          echoDevices: async () => { calls.push('echo'); return { devices: [{ deviceType: 'ECHO', serialNumber: 'REAL-SERIAL' }] }; },
          smartHomeDevices: async () => [],
          smartHomeGroups: async () => [],
          routines: async () => [],
          playerInfo: async (target: string) => { calls.push(`player:${target}`); return playerInfo; },
          mediaInfo: async (target: string) => { calls.push(`media:${target}`); return playerInfo; },
          testVolumeSequence: async (target: string) => { calls.push(`sequence:${target}`); return { status: 'response_received', body: '' }; },
          setVolume: async (target: string, level: number) => {
            calls.push(`volume:${target}:${level}`);
            if (followVolume && playerInfo !== null && typeof playerInfo === 'object') Object.assign(playerInfo, { volume: level });
            return { status: 'response_received', body: '' };
          },
          speak: async (targets: string[], mode: string, text: string) => {
            calls.push(`speak:${targets.join(',')}:${mode}:${text}`);
            return { status: 'response_received', body: '' };
          },
        } as never,
        descriptorFor: async () => undefined,
      };
    },
    print: (text) => out.push(text),
    saveMapping: async () => undefined,
    now: () => NOW,
  };
  return { deps, out, calls, counts: () => ({ connects, started }), cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

test('live commands without approvals dispatch nothing and never connect', async () => {
  const h = await setup([]);
  for (const argv of [['inventory'], ['state', 'x'], ['dnd-read'], ['dnd-apply', 'true', 'a'], ['dnd-restore'], ['routine', 'r', 'd'], ['mutate', 'e', '[]'], ['refresh']]) {
    assert.equal(await runCli(argv, h.deps), 2, argv.join(' '));
  }
  assert.equal(await runCli(['login', 'amazon.example'], h.deps), 2);
  assert.deepEqual(h.counts(), { connects: 0, started: 0 });
  assert.ok(h.out.every((line) => line.includes('not_dispatched')));
  await h.cleanup();
});

test('a probe approval alone is not enough without the session approval', async () => {
  const h = await setup([{ probe: 'inventory-read', targets: ['inventory'], args: {} }]);
  assert.equal(await runCli(['inventory'], h.deps), 2);
  assert.equal(h.counts().connects, 0);
  await h.cleanup();
});

test('recovery check template is offline and a check without approvals never connects', async () => {
  const h = await setup([]);
  try {
    const recoveryId = '00000000-0000-4000-8000-000000000001';
    const checkId = '00000000-0000-4000-8000-000000000002';
    assert.equal(await runCli(['urgent-proof-recovery-template', 'test-echo', recoveryId, checkId], h.deps), 0);
    const templates = JSON.parse(h.out.at(-1) ?? '') as Array<{ probe: string }>;
    assert.deepEqual(templates.map((item) => item.probe), [
      'session-init', 'urgent-proof-recovery-inventory', 'urgent-proof-recovery-volume', 'urgent-proof-recovery-conflict',
    ]);
    assert.equal(await runCli(['urgent-proof-recovery', 'test-echo', recoveryId, checkId], h.deps), 2);
    assert.equal(h.counts().connects, 0);
  } finally { await h.cleanup(); }
});

test('player volume requires matching approval, then reports only a candidate reading', async () => {
  const h = await setup([
    { probe: 'session-init', targets: ['session'], args: {} },
    { probe: 'player-volume', targets: ['test-echo'], args: {} },
  ], { playerInfo: { state: 'IDLE', volume: { volume: 0 }, infoText: { title: 'private track' } } });
  try {
    assert.equal(await runCli(['player-volume', 'other'], h.deps), 2);
    assert.equal(h.counts().connects, 0);
    assert.equal(await runCli(['player-volume', 'test-echo'], h.deps), 0);
    assert.deepEqual(h.calls, ['player:test-echo']);
    assert.deepEqual(JSON.parse(h.out.at(-1) ?? ''), { status: 'candidate_reading', playback: 'IDLE', levelAlexa: 0 });
  } finally { await h.cleanup(); }
});

test('player volume reports unavailable rather than guessing from incomplete data', async () => {
  const h = await setup([
    { probe: 'session-init', targets: ['session'], args: {} },
    { probe: 'player-volume', targets: ['test-echo'], args: {} },
  ], { playerInfo: { volume: { volume: '70' }, state: 'private value' } });
  try {
    assert.equal(await runCli(['player-volume', 'test-echo'], h.deps), 1);
    assert.deepEqual(JSON.parse(h.out.at(-1) ?? ''), {
      status: 'volume_unavailable', playback: 'unknown',
      diagnostics: { bodyType: 'object', root: { playerInfo: 'object' }, player: { volume: 'object', state: 'string' } },
    });
  } finally { await h.cleanup(); }
});

test('media volume requires its own target-bound approval and suppresses unrelated fields', async () => {
  const h = await setup([
    { probe: 'session-init', targets: ['session'], args: {} },
    { probe: 'media-volume', targets: ['test-echo'], args: {} },
  ], { volume: 70, title: 'private track' });
  try {
    assert.equal(await runCli(['player-volume', 'test-echo'], h.deps), 2);
    assert.equal(h.counts().connects, 0);
    assert.equal(await runCli(['media-volume', 'test-echo'], h.deps), 0);
    assert.deepEqual(h.calls, ['media:test-echo']);
    assert.deepEqual(JSON.parse(h.out.at(-1) ?? ''), { status: 'candidate_reading', playback: 'unknown', levelAlexa: 7 });
  } finally { await h.cleanup(); }
});

test('volume sequence test needs its exact approval and a starting level of 1', async () => {
  const args = { boost: 70, beforeWait: 2, restore: 10, afterWait: 10, mode: 'announcement', text: 'This is an announcement volume test.' };
  const approvals = [{ probe: 'session-init', targets: ['session'], args: {} }, { probe: 'volume-sequence-test', targets: ['test-echo'], args }];
  const h = await setup(approvals, { volume: 10 });
  try {
    assert.equal(await runCli(['volume-sequence-test', 'other'], h.deps), 2);
    assert.equal(h.counts().connects, 0);
    assert.equal(await runCli(['volume-sequence-test', 'test-echo'], h.deps), 0);
    assert.deepEqual(h.calls, ['media:test-echo', 'sequence:test-echo']);
    assert.deepEqual(JSON.parse(h.out.at(-1) ?? ''), { status: 'accepted' });
  } finally { await h.cleanup(); }
  const wrongVolume = await setup(approvals, { volume: 30 });
  try {
    assert.equal(await runCli(['volume-sequence-test', 'test-echo'], wrongVolume.deps), 2);
    assert.deepEqual(wrongVolume.calls, ['media:test-echo']);
    assert.deepEqual(JSON.parse(wrongVolume.out.at(-1) ?? ''), { status: 'not_dispatched', reason: 'initial_volume_not_1' });
  } finally { await wrongVolume.cleanup(); }
});

test('separate volume test requires matching approval, reads back and restores once', async () => {
  const approvals = [
    { probe: 'session-init', targets: ['session'], args: {} },
    { probe: 'volume-write-test', targets: ['test-echo'], args: { boost: 70, restore: 10, waitSeconds: 2 } },
  ];
  const h = await setup(approvals, { volume: 10 });
  try {
    assert.equal(await runCli(['volume-write-test', 'other'], h.deps), 2);
    assert.equal(h.counts().connects, 0);
    assert.equal(await runCli(['volume-write-test', 'test-echo'], h.deps), 1);
    assert.deepEqual(h.calls, ['media:test-echo', 'volume:test-echo:70', 'media:test-echo', 'volume:test-echo:10', 'media:test-echo']);
    assert.deepEqual(JSON.parse(h.out.at(-1) ?? ''), {
      status: 'finished', boost: 'accepted', observedBoost: 1, restore: 'accepted', observedRestore: 1,
    });
  } finally { await h.cleanup(); }
  const wrongVolume = await setup(approvals, { volume: 30 });
  try {
    assert.equal(await runCli(['volume-write-test', 'test-echo'], wrongVolume.deps), 2);
    assert.deepEqual(wrongVolume.calls, ['media:test-echo']);
  } finally { await wrongVolume.cleanup(); }
});

test('separate announcement test refuses to speak without a confirmed boost and still restores', async () => {
  const approvals = [
    { probe: 'session-init', targets: ['session'], args: {} },
    { probe: 'volume-speech-test', targets: ['test-echo'], args: { boost: 70, restore: 10, waitSeconds: 2, restoreWaitSeconds: 10, mode: 'announce', text: 'This is an announcement volume test.' } },
  ];
  const h = await setup(approvals, { volume: 10 });
  try {
    assert.equal(await runCli(['volume-speech-test', 'test-echo'], h.deps), 1);
    assert.deepEqual(h.calls, ['media:test-echo', 'volume:test-echo:70', 'media:test-echo', 'volume:test-echo:10', 'media:test-echo']);
    assert.equal((JSON.parse(h.out.at(-1) ?? '') as { announcement: string }).announcement, 'not_dispatched');
  } finally { await h.cleanup(); }
  const changed = await setup(approvals, { volume: 10 }, true);
  try {
    assert.equal(await runCli(['volume-speech-test', 'test-echo'], changed.deps), 0);
    assert.deepEqual(changed.calls, ['media:test-echo', 'volume:test-echo:70', 'media:test-echo', 'speak:test-echo:announce:This is an announcement volume test.', 'volume:test-echo:10', 'media:test-echo']);
    assert.deepEqual(JSON.parse(changed.out.at(-1) ?? ''), { status: 'finished', boost: 'accepted', observedBoost: 7, announcement: 'accepted', restore: 'accepted', observedRestore: 1 });
  } finally { await changed.cleanup(); }
});

test('approved inventory runs and the printed evidence contains no identifiers', async () => {
  const h = await setup([
    { probe: 'session-init', targets: ['session'], args: {} },
    { probe: 'inventory-read', targets: ['inventory'], args: {} },
  ]);
  assert.equal(await runCli(['inventory'], h.deps), 0);
  assert.equal(h.counts().connects, 1);
  assert.deepEqual(h.calls, ['echo']);
  assert.ok(!h.out.join('').includes('REAL-SERIAL'));
  await h.cleanup();
});

test('approval for different targets does not authorize a state read', async () => {
  const h = await setup([
    { probe: 'session-init', targets: ['session'], args: {} },
    { probe: 'state-read', targets: ['other'], args: { id: 'other' } },
  ]);
  assert.equal(await runCli(['state', 'wanted'], h.deps), 2);
  assert.equal(h.counts().connects, 0);
  await h.cleanup();
});

test('approval-template prints a hash for the owner to complete; login needs approval to start', async () => {
  const h = await setup([]);
  assert.equal(await runCli(['approval-template', 'state-read', 'abc', '{"id":"abc"}'], h.deps), 0);
  const [entry] = JSON.parse(h.out[0] ?? '[]') as Array<{ argumentsHash: string; probe: string }>;
  assert.equal(entry?.argumentsHash, hashArguments({ id: 'abc' }));
  assert.equal(entry?.probe, 'state-read');
  assert.equal(await runCli(['unknown-command'], h.deps), 2);
  await h.cleanup();
});

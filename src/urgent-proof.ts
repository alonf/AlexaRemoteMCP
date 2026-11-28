import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { checkApproval } from './approvals.js';
import { parseCatalog } from './catalog.js';
import { hashArguments } from './journal.js';
import type { AlexaPort } from './ports.js';
import { SpeechService, echoesOf } from './speech-service.js';
import { SqliteJournal } from './sqlite-journal.js';
import { UrgentVolume, urgentSpeechDelay, volumeRecoveryStatus } from './urgent-volume.js';

const TEXT = {
  short: 'This is a short volume test.',
  long: 'This is a longer volume test. Please listen to the entire announcement and check that the speaker returns to its previous volume after the message finishes.',
  conflict: 'This is a longer volume test. Please listen to the entire announcement and check that the speaker returns to its previous volume after the message finishes.',
} as const;
type Scenario = keyof typeof TEXT;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const steps = [
  'inventory-initial', 'volume-initial', 'inventory-speech', 'volume-before-boost',
  'boost', 'volume-after-boost', 'announcement', 'inventory-recovery',
  'volume-before-restore', 'restore', 'volume-after-restore',
] as const;
type Step = (typeof steps)[number] | 'manual-conflict';

export function urgentProofPlan(target: string, scenario: string, runId: string) {
  if (!target.trim() || !Object.hasOwn(TEXT, scenario) || !uuid.test(runId)) return undefined;
  const kind = scenario as Scenario;
  const args = { runId, scenario: kind, initial: 10, boost: 70, mode: 'announce', text: TEXT[kind], ...(kind === 'conflict' ? { manualLevel: 30 } : {}) };
  const all: Step[] = [...steps, ...(kind === 'conflict' ? ['manual-conflict' as const] : [])];
  return all.map((step) => ({ probe: `urgent-proof-${step}`, targets: [target], args }));
}

export function urgentProofTemplates(target: string, scenario: string, runId: string) {
  const plan = urgentProofPlan(target, scenario, runId);
  if (!plan) return undefined;
  return [
    { probe: 'session-init', targets: ['session'], argumentsHash: hashArguments({}), notBefore: 'FILL_IN_ISO_TIME', expiresAt: 'FILL_IN_ISO_TIME' },
    ...plan.map((item) => ({ probe: item.probe, targets: item.targets, argumentsHash: hashArguments(item.args), notBefore: 'FILL_IN_ISO_TIME', expiresAt: 'FILL_IN_ISO_TIME' })),
  ];
}

export async function runUrgentProof(input: {
  target: string;
  scenario: string;
  runId: string;
  approvalFile: string;
  connect: () => Promise<{ adapter: AlexaPort }>;
  print: (text: string) => void;
  now: () => Date;
  settle?: (ms: number) => Promise<void>;
  wait?: (ms: number, manager: UrgentVolume, journal: SqliteJournal) => Promise<void>;
}): Promise<number> {
  const plan = urgentProofPlan(input.target, input.scenario, input.runId);
  if (!plan) {
    input.print(JSON.stringify({ status: 'not_dispatched', reason: 'invalid_argument' }));
    return 2;
  }
  const approved = async (probe: string, targets: string[], args: unknown) =>
    (await checkApproval(input.approvalFile, { probe, targets, args }, input.now())).approved;
  if (!await approved('session-init', ['session'], {})) {
    input.print(JSON.stringify({ status: 'not_dispatched', reason: 'session_approval_unavailable' }));
    return 2;
  }
  for (const action of plan) {
    if (!await approved(action.probe, action.targets, action.args)) {
      input.print(JSON.stringify({ status: 'not_dispatched', reason: 'action_approval_unavailable', action: action.probe }));
      return 2;
    }
  }

  const home = dirname(input.approvalFile);
  const journal = new SqliteJournal(join(home, 'urgent-proof.sqlite'));
  let manager: UrgentVolume | undefined;
  let stage = 'recovery_check';
  let mutationAttempted = false;
  const notDispatched = (reason: string): number => {
    input.print(JSON.stringify({ status: 'not_dispatched', reason }));
    return 2;
  };
  try {
    if (journal.volumeRecovery.list().some((record) => record.active)) {
      return notDispatched('unresolved_previous_recovery');
    }
    stage = 'claim_run';
    const marker = createHash('sha256').update(input.runId).digest('hex');
    const claim = await open(join(home, `urgent-proof-${marker}.used`), 'wx', 0o600);
    await claim.close();
    if (!await approved('session-init', ['session'], {})) return notDispatched('session_approval_unavailable');
    stage = 'session_connection';
    const { adapter } = await input.connect();
    const used = new Set<Step>();
    const allow = async (step: Step) => {
      const action = plan.find((item) => item.probe === `urgent-proof-${step}`);
      if (!action || used.has(step) || !await approved(action.probe, action.targets, action.args)) return false;
      used.add(step);
      return true;
    };
    if (!await allow('inventory-initial')) return notDispatched('inventory_approval_unavailable');
    stage = 'initial_inventory';
    const matches = echoesOf(await adapter.echoDevices()).filter((echo) =>
      echo.name.toLowerCase() === input.target.trim().toLowerCase() || echo.serial.toLowerCase() === input.target.trim().toLowerCase());
    if (matches.length !== 1 || !matches[0]?.online) return notDispatched('target_unavailable');
    const serial = matches[0].serial;
    if (!await allow('volume-initial')) return notDispatched('volume_approval_unavailable');
    stage = 'initial_volume_read';
    const initial = await adapter.mediaVolume(serial);
    if (initial.status !== 'available') return notDispatched('initial_volume_unavailable');
    if (initial.level !== 10) return notDispatched('initial_volume_not_1');
    let inventories = 0;
    let reads = 0;
    let writes = 0;
    let speechGate: 'not_invoked' | 'argument_mismatch' | 'approval_unavailable' | 'invoked' = 'not_invoked';
    let speechTransport: 'not_dispatched' | 'unknown' | 'rate_limited' | 'response_received' | undefined;
    let speechRetryAfterMs: number | undefined;
    const guarded: AlexaPort = Object.create(adapter) as AlexaPort;
    guarded.echoDevices = async () => {
      const step = (['inventory-speech', 'inventory-recovery'] as const)[inventories++];
      if (!step || !await allow(step)) throw new Error('not authorized');
      return adapter.echoDevices();
    };
    guarded.mediaVolume = async (device) => {
      const step = (['volume-before-boost', 'volume-after-boost', 'volume-before-restore', 'volume-after-restore'] as const)[reads++];
      if (device !== serial || !step || !await allow(step)) return { status: 'unavailable', fetchedAt: input.now().toISOString(), freshness: 'unknown' };
      return adapter.mediaVolume(device);
    };
    guarded.setVolume = async (device, level) => {
      const step = (['boost', 'restore'] as const)[writes++];
      if (device !== serial || !step || level !== (step === 'boost' ? 70 : 10) || !await allow(step)) return { status: 'not_dispatched' };
      mutationAttempted = true;
      return adapter.setVolume(device, level);
    };
    const text = TEXT[input.scenario as Scenario];
    guarded.speak = async (devices, mode, message) => {
      if (devices.length !== 1 || devices[0] !== serial || mode !== 'announce' || message !== text) {
        speechGate = 'argument_mismatch';
        return { status: 'not_dispatched' };
      }
      if (!await allow('announcement')) {
        speechGate = 'approval_unavailable';
        return { status: 'not_dispatched' };
      }
      speechGate = 'invoked';
      mutationAttempted = true;
      const response = await adapter.speak(devices, mode, message);
      speechTransport = response.status;
      if (response.status === 'rate_limited') speechRetryAfterMs = response.retryAfterMs;
      return response;
    };
    const catalog = parseCatalog(JSON.stringify({ version: 1, devices: {
      [serial]: { category: 'other', speaker: { announce: true, urgent: true, volume: true, urgentBoost: true, urgentVolume: 70 } },
    } }));
    manager = new UrgentVolume(guarded, journal.volumeRecovery, { canRestore: (id, original, boost) => id === serial && original === 10 && boost === 70 }, input.now, input.settle);
    const speech = new SpeechService(guarded, journal, { policy: 'allow', targets: [], urgentReasons: ['test'], catalog: () => catalog }, undefined, input.now, manager);
    if (input.scenario === 'conflict') {
      if (!await allow('manual-conflict')) return notDispatched('manual_approval_unavailable');
      input.print('Only if the announcement starts, manually change the speaker to Alexa volume 3 during it.');
    }
    stage = 'speech_and_recovery';
    const result = await speech.say({ principal: 'proof-owner', client: 'local-proof' }, { text, mode: 'announce', devices: [input.target], reason: 'test' });
    const pending = journal.volumeRecovery.list().some((record) =>
      record.operationId === result.operationId && record.active && record.phase === 'boost_accepted');
    if (result.status === 'accepted' || (result.status === 'not_dispatched' && pending)) {
      const duration = urgentSpeechDelay(text) + 10_000;
      if (input.wait) await input.wait(duration, manager, journal);
      else await new Promise<void>((resolve) => setTimeout(resolve, duration));
    }
    const ids = new Set(journal.volumeRecovery.list().filter((record) => record.operationId === result.operationId).map((record) => record.id));
    const records = volumeRecoveryStatus(journal.volumeRecovery, input.now()).filter((record) => ids.has(record.id));
    input.print(JSON.stringify({
      speech: result.status,
      recovery: records,
      ...(result.status === 'accepted' ? {} : { speechDiagnostics: {
        gate: speechGate,
        ...(speechTransport ? { transport: speechTransport } : {}),
        ...(speechTransport === 'rate_limited' ? { httpStatus: 429, retryAfterMs: speechRetryAfterMs ?? null } : {}),
      } }),
    }));
    const latest = records.at(-1);
    return result.status === 'accepted' && latest?.boost === 'observed'
      && latest.restore === (input.scenario === 'conflict' ? 'conflict' : 'observed') ? 0 : 1;
  } catch (error) {
    if (stage === 'claim_run' && (error as NodeJS.ErrnoException)?.code === 'EEXIST') return notDispatched('run_already_used');
    input.print(JSON.stringify({ status: mutationAttempted ? 'unknown' : 'not_dispatched', reason: 'runner_error', stage }));
    return mutationAttempted ? 1 : 2;
  } finally {
    manager?.close();
    journal.close();
  }
}

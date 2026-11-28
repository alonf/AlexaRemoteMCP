import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { checkApproval } from './approvals.js';
import { hashArguments } from './journal.js';
import type { AlexaPort } from './ports.js';
import { echoesOf } from './speech-service.js';
import { SqliteJournal } from './sqlite-journal.js';
import { volumeTargetDigest } from './urgent-volume.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const steps = ['inventory', 'volume', 'conflict'] as const;

function plan(target: string, recoveryId: string, checkId: string) {
  if (!target.trim() || !uuid.test(recoveryId) || !uuid.test(checkId)) return undefined;
  const args = { recoveryId, checkId };
  return steps.map((step) => ({ probe: `urgent-proof-recovery-${step}`, targets: [target], args }));
}

export function urgentProofRecoveryTemplates(target: string, recoveryId: string, checkId: string) {
  const actions = plan(target, recoveryId, checkId);
  if (!actions) return undefined;
  return [
    { probe: 'session-init', targets: ['session'], argumentsHash: hashArguments({}), notBefore: 'FILL_IN_ISO_TIME', expiresAt: 'FILL_IN_ISO_TIME' },
    ...actions.map((action) => ({
      probe: action.probe, targets: action.targets, argumentsHash: hashArguments(action.args),
      notBefore: 'FILL_IN_ISO_TIME', expiresAt: 'FILL_IN_ISO_TIME',
    })),
  ];
}

export async function runUrgentProofRecovery(input: {
  target: string;
  recoveryId: string;
  checkId: string;
  approvalFile: string;
  connect: () => Promise<{ adapter: AlexaPort }>;
  print: (text: string) => void;
  now: () => Date;
}): Promise<number> {
  const actions = plan(input.target, input.recoveryId, input.checkId);
  const report = (reason: string) => {
    input.print(JSON.stringify({ status: 'unchanged', reason }));
    return 2;
  };
  if (!actions) return report('invalid_argument');
  const approved = async (probe: string, targets: string[], args: unknown) =>
    (await checkApproval(input.approvalFile, { probe, targets, args }, input.now())).approved;
  const allow = async (step: typeof steps[number]) => {
    const action = actions.find((item) => item.probe === `urgent-proof-recovery-${step}`);
    return !!action && await approved(action.probe, action.targets, action.args);
  };
  if (!await approved('session-init', ['session'], {})) return report('session_approval_unavailable');
  for (const step of steps) if (!await allow(step)) return report(`${step}_approval_unavailable`);

  const home = dirname(input.approvalFile);
  const journal = new SqliteJournal(join(home, 'urgent-proof.sqlite'));
  try {
    const record = journal.volumeRecovery.get(input.recoveryId);
    if (!record?.active || record.phase !== 'boost_accepted' || !record.deadline
      || Date.parse(record.deadline) > input.now().getTime()
      || journal.volumeRecovery.speeches(record.id).some((item) => item.state === 'reserved' || item.state === 'inflight')) {
      return report('recovery_not_eligible');
    }
    const marker = createHash('sha256').update(input.checkId).digest('hex');
    try {
      const claim = await open(join(home, `urgent-proof-recovery-${marker}.used`), 'wx', 0o600);
      await claim.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return report('check_already_used');
      throw error;
    }
    if (!await approved('session-init', ['session'], {})) return report('session_approval_unavailable');
    const { adapter } = await input.connect();
    if (!await allow('inventory')) return report('inventory_approval_unavailable');
    const matches = echoesOf(await adapter.echoDevices()).filter((echo) =>
      echo.name.toLowerCase() === input.target.trim().toLowerCase() || echo.serial.toLowerCase() === input.target.trim().toLowerCase());
    if (matches.length !== 1 || !matches[0]?.online || volumeTargetDigest(matches[0].serial) !== record.targetDigest) {
      return report('target_unavailable_or_mismatched');
    }
    if (!await allow('volume')) return report('volume_approval_unavailable');
    const current = await adapter.mediaVolume(matches[0].serial);
    if (current.status !== 'available') return report('volume_unavailable');
    if (current.level === record.boost) return report('volume_matches_boost');
    if (!await allow('conflict')) return report('conflict_approval_unavailable');
    if (!journal.volumeRecovery.markObservedConflict(record.id, record.targetDigest, record.boost, input.now())) {
      return report('recovery_changed');
    }
    input.print(JSON.stringify({ status: 'conflict_recorded', volumeWrite: false }));
    return 0;
  } catch {
    return report('check_error');
  } finally {
    journal.close();
  }
}

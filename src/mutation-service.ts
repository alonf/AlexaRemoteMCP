import { type ApprovalSigner } from './approval.js';
import { type ApprovalInput, type ApprovalRefusal, gateApproval } from './approval-gate.js';
import { evaluateMutationPolicy, type MutationAction, type MutationPolicy, type PolicyRefusal, type PositionDirection } from './mutation-policy.js';
import { normalizeDeviceControlBody, normalizeWrite, verified, type Outcome, type OutcomeStatus } from './outcomes.js';
import type { AlexaPort, AlexaTransportDiagnostic } from './ports.js';
import type { Operation } from './catalog.js';
import { readDeviceState } from './read-probes.js';
import { type OperationContext, SqliteJournal } from './sqlite-journal.js';
import { TargetOrdering } from './target-ordering.js';
import { readThermostatState, supportsSetpoints, supportsThermostatMode, thermostatMatches, thermostatParameters, validateTemperature, type ThermostatCommand } from './thermostat.js';

export type DeviceCommand =
  | { kind: 'power'; on: boolean }
  | { kind: 'brightness'; level: number }
  | { kind: 'position'; direction: PositionDirection }
  | { kind: 'volume'; level: number }
  | { kind: 'volume_step'; steps: number }
  | { kind: 'mute'; muted: boolean }
  | ThermostatCommand;

export interface MutationReply {
  status: OutcomeStatus | 'key_conflict' | 'approval_required' | 'confirmation_required';
  operationId?: string;
  reason?: PolicyRefusal | ApprovalRefusal;
  // Present only with `confirmation_required`: the spoken-confirmation fallback for clients that cannot elicit.
  question?: string;
  approvalId?: string;
  instructions?: string;
  replayed?: boolean;
  verification?: Outcome['verification'];
  // Present only with `approval_required`: the MRTR fields for the client to answer and retry.
  approval?: { inputRequests: Record<string, unknown>; requestState: string };
}

const OPERATION_NAMES = { power: 'device-power', brightness: 'device-brightness', position: 'device-position', temperature: 'thermostat-temperature', thermostat_mode: 'thermostat-mode',
  volume: 'device-volume', volume_step: 'device-volume-step', mute: 'device-mute' } as const;

interface Description {
  action: MutationAction;
  direction?: PositionDirection;
  operation: Operation;
  parameters: unknown;
  phrase: string;
  expect?: { namespace: string; name: string; value: unknown };
}

interface DispatchDiagnostic {
  elapsedMs: number;
  result: string;
  transport: AlexaTransportDiagnostic[];
  retry?: { plannedMs: number; elapsedMs: number };
}

function recordTransport(events: AlexaTransportDiagnostic[], event: AlexaTransportDiagnostic): void {
  if (event.kind === 'response' && Number.isInteger(event.status) && event.status >= 100 && event.status <= 599 && Number.isFinite(event.elapsedMs) && event.elapsedMs >= 0) {
    events.push({ kind: 'response', status: event.status, elapsedMs: event.elapsedMs });
  } else if (event.kind === 'retry' && (event.reason === 'throttled' || event.reason === 'unavailable') && Number.isFinite(event.delayMs) && event.delayMs >= 0) {
    events.push({ kind: 'retry', reason: event.reason, delayMs: event.delayMs });
  } else if (event.kind === 'error' && (event.reason === 'timeout' || event.reason === 'network' || event.reason === 'closed')) {
    events.push({ kind: 'error', reason: event.reason });
  }
}

function describe(command: DeviceCommand): Description {
  if (command.kind === 'thermostat_mode') {
    return { action: command.kind, operation: command.kind, parameters: thermostatParameters(command), phrase: `set thermostat mode to ${command.mode} on` };
  }
  if (command.kind === 'temperature') {
    const value = 'temperature' in command ? `${command.temperature}` : `heat to ${command.lower}, cool to ${command.upper}`;
    return { action: command.kind, operation: command.kind, parameters: thermostatParameters(command), phrase: `set temperature to ${value} ${command.scale} on` };
  }
  if (command.kind === 'power') {
    return {
      action: 'power',
      operation: command.on ? 'power_on' : 'power_off',
      parameters: { action: command.on ? 'turnOn' : 'turnOff' },
      phrase: command.on ? 'turn on' : 'turn off',
      expect: { namespace: 'Alexa.PowerController', name: 'powerState', value: command.on ? 'ON' : 'OFF' },
    };
  }
  if (command.kind === 'volume') {
    return {
      action: 'volume_set',
      operation: 'volume',
      parameters: { action: 'setVolume', volume: command.level },
      phrase: `set volume to ${command.level} on`,
      expect: { namespace: 'Alexa.Speaker', name: 'volume', value: command.level },
    };
  }
  if (command.kind === 'volume_step') {
    // StepSpeaker reports no state, so a step can only ever be accepted, not verified.
    return {
      action: 'volume_step',
      operation: 'volume',
      parameters: { action: 'adjustVolume', volumeSteps: command.steps },
      phrase: `turn the volume ${command.steps > 0 ? 'up' : 'down'} ${Math.abs(command.steps)} step${Math.abs(command.steps) === 1 ? '' : 's'} on`,
    };
  }
  if (command.kind === 'mute') {
    return {
      action: 'mute',
      operation: 'mute',
      parameters: { action: 'setMute', mute: command.muted },
      phrase: command.muted ? 'mute' : 'unmute',
      expect: { namespace: 'Alexa.Speaker', name: 'muted', value: command.muted },
    };
  }
  if (command.kind === 'position') {
    // The parameters come from the device's own ModeController, resolved by the policy.
    const d = command.direction;
    const operation: Operation = d === 'open' || d === 'close' ? d : d.startsWith('stop') ? 'stop' : 'step';
    const phrase = d === 'open' || d === 'close' ? d
      : d === 'stop_up' ? 'stop the upward movement of'
        : d === 'stop_down' ? 'stop the downward movement of'
          : d === 'step_up' ? 'step up' : 'step down';
    return { action: 'position', direction: d, operation, parameters: undefined, phrase };
  }
  return {
    action: 'brightness',
    operation: 'brightness',
    parameters: { action: 'setBrightness', brightness: command.level },
    phrase: `set brightness to ${command.level}% on`,
    expect: { namespace: 'Alexa.BrightnessController', name: 'brightness', value: command.level },
  };
}

// The single path for device mutations: policy, optional owner approval, then journal, ordered dispatch and verification.
export class MutationService {
  private readonly ordering = new TargetOrdering();

  constructor(
    private readonly adapter: AlexaPort,
    private readonly journal: SqliteJournal,
    private readonly policy: MutationPolicy,
    private readonly now: () => Date = () => new Date(),
    private readonly retryDelaysMs: readonly number[] = [2000, 6000, 15000],
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly inventoryTtlMs = 5 * 60_000,
    private readonly approvals?: ApprovalSigner,
  ) {}

  onApprovalRequested?: (summary: string) => void;
  onCompleted?: (summary: string, status: string) => void;

  private inventory: { at: number; body: unknown } | undefined;

  // The policy check needs the inventory only to classify the target; a short cache keeps write bursts from
  // adding a full inventory read to every call. Failures are never cached.
  private readonly cachedInventory = {
    smartHomeDevices: async (): Promise<unknown> => {
      const at = this.now().getTime();
      if (this.inventory && at - this.inventory.at < this.inventoryTtlMs) return this.inventory.body;
      const body = await this.adapter.smartHomeDevices();
      this.inventory = { at, body };
      return body;
    },
  };

  // A 429 means Amazon refused before the skill ran, so retrying cannot duplicate the action.
  private async dispatch(controlId: string, parameters: unknown, diagnostics: DispatchDiagnostic[], guard?: () => Promise<Outcome | undefined>, isCurrent?: () => boolean): Promise<Outcome> {
    for (let attempt = 0; ; attempt += 1) {
      if (guard) {
        const refusal = await guard();
        if (refusal) return refusal;
        if (!isCurrent?.()) return { status: 'superseded' };
      }
      const attemptStarted = Date.now();
      const diagnostic: DispatchDiagnostic = { elapsedMs: 0, result: 'exception', transport: [] };
      diagnostics.push(diagnostic);
      let response;
      try {
        response = await this.adapter.controlDevice(controlId, parameters, (event) => recordTransport(diagnostic.transport, event));
        diagnostic.result = response.status;
      } finally {
        diagnostic.elapsedMs = Date.now() - attemptStarted;
      }
      if (guard) console.log(`thermostat-dispatch attempt=${attempt + 1} result=${response.status}`);
      const delay = this.retryDelaysMs[attempt];
      if (response.status !== 'rate_limited' || delay === undefined) {
        return normalizeWrite(response, (body) => normalizeDeviceControlBody(body, [controlId]));
      }
      const retryStarted = Date.now();
      try {
        await this.sleep(delay);
      } finally {
        diagnostic.retry = { plannedMs: delay, elapsedMs: Date.now() - retryStarted };
      }
    }
  }

  async execute(
    context: OperationContext,
    targetId: string,
    command: DeviceCommand,
    approval: ApprovalInput = { canElicit: false },
  ): Promise<MutationReply> {
    const described = describe(command);
    const { action, expect } = described;

    const startedAt = Date.now();
    const decision = await evaluateMutationPolicy(this.cachedInventory, this.policy, targetId, action, described.direction, described.operation);
    const policyMs = Date.now() - startedAt;
    if (!decision.allowed) return { status: 'rejected', reason: decision.reason };

    const controlId = decision.controlId;
    const parameters = decision.parameters ?? described.parameters;
    const operation = OPERATION_NAMES[command.kind];
    const thermostat = command.kind === 'temperature' || command.kind === 'thermostat_mode';
    if (thermostat && (!decision.stateId || !decision.thermostatCapability)) return { status: 'rejected', reason: 'unsupported_capability' };
    if (command.kind === 'thermostat_mode' && !supportsThermostatMode(decision.thermostatCapability!, command.mode)) {
      return { status: 'rejected', reason: 'unsupported_capability' };
    }
    if (command.kind === 'temperature') {
      if (!supportsSetpoints(decision.thermostatCapability!, command)) return { status: 'rejected', reason: 'unsupported_capability' };
      const state = await readThermostatState(this.adapter, decision.stateId!, this.now(), 'preflight');
      if (!state) return { status: 'rejected', reason: 'thermostat_state_unavailable' };
      if (!validateTemperature(command, state, this.now())) {
        console.log('thermostat-validation stage=preflight result=invalid');
        return { status: 'rejected', reason: 'invalid_thermostat_request' };
      }
    }

    let approvedNonce: string | undefined;
    let gateMs: number | undefined;
    if (decision.mode === 'approve') {
      const binding = thermostat ? { controlId, stateId: decision.stateId, parameters } : parameters;
      const gateStarted = Date.now();
      const gate = await gateApproval({ signer: this.approvals, journal: this.journal, now: this.now, onApprovalRequested: this.onApprovalRequested }, context, targetId, operation, binding, `${described.phrase} "${decision.label}"`, approval, process.env.CHAT_CONFIRMATION !== 'off');
      gateMs = Date.now() - gateStarted;
      // Timing only (no identifiers): shows whether the wait before an action is the inventory lookup or the approval step.
      console.log(`mutation-timing policy_ms=${policyMs} gate_ms=${Date.now() - startedAt - policyMs} result=${'status' in gate ? gate.status : 'approved'}`);
      if ('status' in gate) return gate;
      approvedNonce = gate.nonce;
    }

    const args = thermostat ? { targetId, controlId, stateId: decision.stateId, parameters } : { targetId, parameters };
    const journalStarted = Date.now();
    let opened;
    try {
      opened = await this.journal.open(context, operation, args, [targetId], this.now());
    } catch {
      return { status: 'not_dispatched' };
    }
    if (opened.kind === 'key_conflict') return { status: 'key_conflict' };
    if (opened.kind === 'replayed') {
      const { outcome, operationId } = opened.record;
      return {
        status: outcome?.status ?? 'unknown',
        operationId,
        replayed: true,
        ...(outcome?.verification ? { verification: outcome.verification } : {}),
      };
    }

    const operationId = opened.record.operationId;
    const journalMs = Date.now() - journalStarted;
    if (approvedNonce) {
      try {
        this.journal.linkApproval(approvedNonce, operationId);
      } catch {
        // The approval is already consumed; the missing link only weakens the audit trail.
      }
    }
    let outcome: Outcome;
    const attempts: DispatchDiagnostic[] = [];
    let queueMs: number | undefined;
    let verification: { elapsedMs: number; result: string; transport: AlexaTransportDiagnostic[] } | undefined;
    const queuedAt = Date.now();
    try {
      outcome = await this.ordering.run([decision.stateId ?? controlId], async (order) => {
        queueMs = Date.now() - queuedAt;
        const guard = thermostat ? async (): Promise<Outcome | undefined> => {
          if (!order.isCurrent()) return { status: 'superseded' };
          const current = await evaluateMutationPolicy(this.cachedInventory, this.policy, targetId, action, described.direction, described.operation);
          if (!order.isCurrent()) return { status: 'superseded' };
          if (!current.allowed || current.controlId !== controlId || current.stateId !== decision.stateId || !current.thermostatCapability) {
            console.log('thermostat-guard result=policy_or_target_changed');
            return { status: 'not_dispatched' };
          }
          if (command.kind === 'thermostat_mode' && !supportsThermostatMode(current.thermostatCapability, command.mode)) {
            console.log('thermostat-guard result=unsupported_mode');
            return { status: 'not_dispatched' };
          }
          if (command.kind === 'temperature') {
            if (!supportsSetpoints(current.thermostatCapability, command)) {
              console.log('thermostat-guard result=unsupported_setpoints');
              return { status: 'not_dispatched' };
            }
            const state = await readThermostatState(this.adapter, current.stateId!, this.now(), 'dispatch');
            if (!order.isCurrent()) return { status: 'superseded' };
            if (!state) return { status: 'not_dispatched' };
            if (!validateTemperature(command, state, this.now())) {
              console.log('thermostat-validation stage=dispatch result=invalid');
              return { status: 'not_dispatched' };
            }
          }
          return undefined;
        } : undefined;
        let result = await order.step(() => this.dispatch(controlId, parameters, attempts, guard, order.isCurrent));
        if (result.status === 'accepted' && thermostat) {
          const readAt = this.now();
          const check = await order.step(async () => {
            const state = await readThermostatState(this.adapter, decision.stateId!, readAt, 'verification');
            return state && thermostatMatches(command, state, readAt) ? verified(result, 'state_read', readAt) : result;
          });
          if (check.status === 'verified') result = check;
        } else if (result.status === 'accepted' && expect) {
          const readAt = this.now();
          const check = await order.step(async () => {
            const verificationStarted = Date.now();
            const transport: AlexaTransportDiagnostic[] = [];
            const state = await readDeviceState(this.adapter, controlId, readAt, undefined, (event) => recordTransport(transport, event), { skipThrottleRetry: true });
            verification = { elapsedMs: Date.now() - verificationStarted, result: state.status, transport };
            const match = state.status === 'ok' && state.items.some((item) =>
              item.namespace === expect.namespace && item.property === expect.name
              && JSON.stringify(item.value) === JSON.stringify(expect.value));
            return match ? verified(result, 'state_read', readAt) : result;
          });
          if (check.status === 'verified') result = check;
        }
        return result;
      });
    } catch {
      outcome = { status: 'unknown' };
    }
    queueMs ??= Date.now() - queuedAt;
    try {
      await this.journal.end(operationId, outcome, this.now());
    } catch {
      // Recovery reports the incomplete record as unknown.
    }
    console.log(`mutation-diagnostic ${JSON.stringify({
      policyMs, ...(gateMs === undefined ? {} : { gateMs }), journalMs, queueMs, attempts, ...(verification ? { verification } : {}),
      result: outcome.status, totalMs: Date.now() - startedAt,
    })}`);
    try { this.onCompleted?.(`${described.phrase} "${decision.label}"`, outcome.status); } catch { /* the doorbell never blocks the reply */ }
    return {
      status: outcome.status,
      operationId,
      ...(outcome.verification ? { verification: outcome.verification } : {}),
    };
  }
}

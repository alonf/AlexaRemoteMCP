import { createHash } from 'node:crypto';
import { type ApprovalInput, type ApprovalRefusal, type GateReply, gateApproval } from './approval-gate.js';
import type { ApprovalSigner } from './approval.js';
import { normalizeWrite, type Outcome, type OutcomeStatus } from './outcomes.js';
import type { AlexaPort } from './ports.js';
import type { Catalog, SpeakerFlags } from './catalog.js';
import type { OperationContext, SqliteJournal } from './sqlite-journal.js';
import { urgentSpeechDelay, type UrgentVolume } from './urgent-volume.js';

export type SpeakPolicy = 'off' | 'approve' | 'allow';
export const MAX_SPEECH_CHARS = 250;
export const DEFAULT_VOLUME_MAX = 70;
export const SPEECH_LIMIT = { count: 5, windowMs: 10 * 60_000 };
export const SHARED_SPEECH_LIMIT = 2;
export const SPEECH_429_COOLDOWN_MS = 15 * 60_000;

export type SpeechRefusal = 'invalid_text' | 'invalid_level' | 'target_not_allowed' | 'device_offline' | 'rate_limited' | 'speech_off' | 'master_disabled' | ApprovalRefusal;

export interface SpeechReply {
  status: OutcomeStatus | 'approval_required' | 'confirmation_required';
  reason?: SpeechRefusal;
  operationId?: string;
  question?: string;
  approvalId?: string;
  instructions?: string;
  approval?: { inputRequests: Record<string, unknown>; requestState: string };
}

export interface Speaker {
  name: string;
  online: boolean;
}

export interface Echo {
  serial: string;
  name: string;
  online: boolean;
  deviceType?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Control characters are stripped; anything that looks like markup is refused rather than escaped.
export function cleanText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length === 0 || text.length > MAX_SPEECH_CHARS || /[<>]/.test(text)) return undefined;
  return text;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

export function echoesOf(body: unknown): Echo[] {
  const devices = isRecord(body) && Array.isArray(body.devices) ? body.devices : [];
  const found: Echo[] = [];
  for (const device of devices) {
    if (!isRecord(device)) continue;
    const serial = device.serialNumber;
    const name = device.accountName;
    if (typeof serial !== 'string' || typeof name !== 'string' || !serial || !name) continue;
    found.push({
      serial, name, online: device.online === true,
      ...(typeof device.deviceType === 'string' ? { deviceType: device.deviceType } : {}),
    });
  }
  return found;
}

// Says short texts on the owner's allowed Echo devices. Records hold only a digest, a target count and the outcome.
export class SpeechService {
  private readonly attempts: number[] = [];

  onApprovalRequested?: (summary: string) => void;
  onUrgent?: (reason: string) => void;
  private readonly urgentAttempts: number[] = [];
  private throttleFault = false;

  constructor(
    private readonly adapter: AlexaPort,
    private readonly journal: SqliteJournal,
    private readonly settings: {
      policy: SpeakPolicy;
      targets: readonly string[];
      urgentReasons?: readonly string[];
      urgentLimit?: number;
      volumeMax?: number;
      catalog?: () => Catalog;
      sharedLimit?: number;
      cooldownMs?: number;
      masterDisabled?: (principal: string, echo: Echo) => boolean;
    },
    private readonly approvals: ApprovalSigner | undefined,
    private readonly now: () => Date = () => new Date(),
    private readonly urgentVolume?: UrgentVolume,
  ) {}

  // Once any Echo has speaker flags in the catalog, the flags decide and SPEAK_TARGETS is ignored.
  private flagged(): boolean {
    for (const entry of this.settings.catalog?.().values() ?? []) if (entry.speaker) return true;
    return false;
  }

  private flags(echo: Echo): SpeakerFlags | undefined {
    return this.settings.catalog?.().get(echo.serial)?.speaker;
  }

  private allowed(echo: Echo, use: 'announce' | 'volume' = 'announce'): boolean {
    if (this.flagged()) return this.flags(echo)?.[use] === true;
    const { targets } = this.settings;
    return targets.includes('*') || targets.some((t) => t.toLowerCase() === echo.name.toLowerCase() || t === echo.serial);
  }

  private masterDisabled(principal: string, echo: Echo): boolean {
    try { return this.settings.masterDisabled?.(principal, echo) ?? false; }
    catch { return true; }
  }

  async speakers(): Promise<Speaker[]> {
    if (this.settings.policy === 'off') return [];
    const echoes = echoesOf(await this.adapter.echoDevices());
    return echoes.filter((e) => this.allowed(e) || this.allowed(e, 'volume')).map((e) => ({ name: e.name, online: e.online }));
  }

  private overLimit(at: number, window = this.attempts, max = SPEECH_LIMIT.count): boolean {
    while (window.length > 0 && at - (window[0] as number) >= SPEECH_LIMIT.windowMs) window.shift();
    return window.length >= max;
  }

  async say(
    context: OperationContext,
    request: { text: unknown; mode: 'speak' | 'announce'; devices: string[]; reason?: unknown },
    approval: ApprovalInput = { canElicit: false },
  ): Promise<SpeechReply> {
    if (this.settings.policy === 'off') return { status: 'rejected', reason: 'speech_off' };
    const text = cleanText(request.text);
    if (!text) return { status: 'rejected', reason: 'invalid_text' };
    const wanted = [...new Set(request.devices.map((d) => d.trim().toLowerCase()).filter(Boolean))];
    if (wanted.length === 0 || (request.mode === 'speak' && wanted.length !== 1)) return { status: 'rejected', reason: 'target_not_allowed' };

    let echoes: Echo[];
    try {
      echoes = echoesOf(await this.adapter.echoDevices());
    } catch {
      return { status: 'not_dispatched' };
    }
    const chosen = wanted.map((name) => echoes.find((e) => this.allowed(e) && (e.name.toLowerCase() === name || e.serial.toLowerCase() === name)));
    // Unknown and disallowed devices get the same answer.
    if (chosen.some((e) => e === undefined)) return { status: 'rejected', reason: 'target_not_allowed' };
    const targets = [...new Map((chosen as Echo[]).map((e) => [e.serial, e])).values()];
    if (targets.some((e) => !e.online)) return { status: 'rejected', reason: 'device_offline' };
    if (targets.some((echo) => this.masterDisabled(context.principal, echo))) {
      return { status: 'rejected', reason: 'master_disabled' };
    }
    const at = this.now().getTime();
    const reason = typeof request.reason === 'string' ? request.reason.trim().toLowerCase() : '';
    const urgent = reason !== '' && (this.settings.urgentReasons ?? []).includes(reason)
      && (!this.flagged() || targets.every((e) => this.flags(e)?.urgent === true));
    // Over the urgent limit is a refusal, never a downgrade to the approval path.
    if (urgent && this.overLimit(at, this.urgentAttempts, this.settings.urgentLimit ?? 2)) return { status: 'rejected', reason: 'rate_limited' };
    if (!urgent && this.overLimit(at)) return { status: 'rejected', reason: 'rate_limited' };
    try {
      if (this.throttleFault) return { status: 'not_dispatched' };
      if (this.journal.speechThrottle.blocked(at, this.settings.sharedLimit ?? SHARED_SPEECH_LIMIT, SPEECH_LIMIT.windowMs)) {
        return { status: 'rejected', reason: 'rate_limited' };
      }
    } catch {
      return { status: 'not_dispatched' };
    }

    const serials = targets.map((e) => e.serial).sort();
    const targetId = `speech:${digest(serials.join('|'))}`;
    const parameters = { text, mode: request.mode };
    let nonce: string | undefined;
    if (this.settings.policy === 'approve' && !urgent) {
      const names = targets.map((e) => e.name).join(', ');
      const summary = `${request.mode === 'speak' ? 'say' : 'announce'} "${text}" on ${names}`;
      const gate: { nonce: string } | GateReply = await gateApproval(
        { signer: this.approvals, journal: this.journal, now: this.now, onApprovalRequested: this.onApprovalRequested },
        context, targetId, 'speech', parameters, summary, approval, process.env.CHAT_CONFIRMATION !== 'off',
      );
      if ('status' in gate) return gate as SpeechReply;
      nonce = gate.nonce;
    }

    let opened;
    try {
      opened = await this.journal.open(context, urgent ? `speech-urgent:${reason}` : 'speech', { targetId, parameters }, [`speech:${targets.length}`], this.now());
    } catch {
      return { status: 'not_dispatched' };
    }
    if (opened.kind !== 'created') return { status: 'rejected', reason: 'approval_invalid' };
    const operationId = opened.record.operationId;
    if (nonce) {
      try { this.journal.linkApproval(nonce, operationId); } catch { /* audit link only */ }
    }

    try {
      if (this.throttleFault || !this.journal.speechThrottle.reserve(this.now().getTime(), this.settings.sharedLimit ?? SHARED_SPEECH_LIMIT, SPEECH_LIMIT.windowMs)) {
        await this.journal.end(operationId, { status: 'not_dispatched' }, this.now());
        return { status: 'rejected', reason: 'rate_limited', operationId };
      }
    } catch {
      try { await this.journal.end(operationId, { status: 'not_dispatched' }, this.now()); } catch { /* journal unavailable */ }
      return { status: 'not_dispatched', operationId };
    }
    (urgent ? this.urgentAttempts : this.attempts).push(this.now().getTime());
    const preparation = urgent && this.urgentVolume
      ? await Promise.allSettled(targets.map(async (echo) => {
        const flags = this.flags(echo);
        const target = flags?.announce && flags.urgent && flags.volume && flags.urgentBoost
          ? Math.min(flags.urgentVolume ?? 70, flags.volumeMax ?? this.settings.volumeMax ?? DEFAULT_VOLUME_MAX, this.settings.volumeMax ?? DEFAULT_VOLUME_MAX)
          : undefined;
        return this.urgentVolume?.prepare(echo.serial, target, operationId, urgentSpeechDelay(text),
          () => targets.every((targetEcho) => !this.masterDisabled(context.principal, targetEcho)));
      }))
      : [];
    const recoveryIds = preparation.flatMap((item) => item.status === 'fulfilled' && item.value ? [item.value] : []);
    const failedPreparation = preparation.some((item) => item.status === 'rejected');
    if (!failedPreparation && targets.some((echo) => this.masterDisabled(context.principal, echo))) {
      this.urgentVolume?.cancelUnsentSpeech(recoveryIds, operationId);
      try { await this.journal.end(operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recovery reports unknown */ }
      return { status: 'rejected', reason: 'master_disabled', operationId };
    }
    const begun = failedPreparation ? [] : this.urgentVolume?.beginSpeech(recoveryIds, operationId) ?? [];
    if (failedPreparation || begun.length !== recoveryIds.length) {
      this.urgentVolume?.cancelUnsentSpeech(recoveryIds, operationId);
      try { await this.journal.end(operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recovery reports unknown */ }
      return { status: 'not_dispatched', operationId };
    }
    if (urgent) {
      try { this.onUrgent?.(reason); } catch { /* the doorbell never blocks the announcement */ }
    }
    let outcome: Outcome;
    try {
      const response = await this.adapter.speak(serials, request.mode, text);
      if (response.status === 'rate_limited') {
        try {
          this.journal.speechThrottle.cooldown(this.now().getTime() + (response.retryAfterMs ?? this.settings.cooldownMs ?? SPEECH_429_COOLDOWN_MS));
        } catch {
          this.throttleFault = true;
        }
      }
      outcome = normalizeWrite(response, (body) => {
        if (isRecord(body) && ((Array.isArray(body.errors) && body.errors.length > 0) || body.success === false)) return { status: 'failed' };
        return { status: 'accepted' };
      });
    } catch {
      outcome = { status: 'unknown' };
    }
    this.urgentVolume?.finishSpeech(begun, operationId, outcome.status === 'accepted' || outcome.status === 'not_dispatched');
    try { await this.journal.end(operationId, outcome, this.now()); } catch { /* recovery reports unknown */ }
    return { status: outcome.status, operationId };
  }

  // Sets one allowed Echo's volume, clamped to the ceiling. Always approved unless the policy is allow.
  async setVolume(
    context: OperationContext,
    request: { device: string; level: unknown },
    approval: ApprovalInput = { canElicit: false },
  ): Promise<SpeechReply & { level?: number }> {
    if (this.settings.policy === 'off') return { status: 'rejected', reason: 'speech_off' };
    if (typeof request.level !== 'number' || !Number.isInteger(request.level) || request.level < 0 || request.level > 100) {
      return { status: 'rejected', reason: 'invalid_level' };
    }
    const name = request.device.trim().toLowerCase();
    let echoes: Echo[];
    try {
      echoes = echoesOf(await this.adapter.echoDevices());
    } catch {
      return { status: 'not_dispatched' };
    }
    const echo = name ? echoes.find((e) => this.allowed(e, 'volume') && (e.name.toLowerCase() === name || e.serial.toLowerCase() === name)) : undefined;
    if (!echo) return { status: 'rejected', reason: 'target_not_allowed' };
    const level = Math.min(request.level, this.flags(echo)?.volumeMax ?? this.settings.volumeMax ?? DEFAULT_VOLUME_MAX, this.settings.volumeMax ?? DEFAULT_VOLUME_MAX);
    if (!echo.online) return { status: 'rejected', reason: 'device_offline' };
    const at = this.now().getTime();
    if (this.overLimit(at)) return { status: 'rejected', reason: 'rate_limited' };

    const targetId = `speech:${digest(echo.serial)}`;
    const parameters = { level };
    let nonce: string | undefined;
    if (this.settings.policy === 'approve') {
      const gate: { nonce: string } | GateReply = await gateApproval(
        { signer: this.approvals, journal: this.journal, now: this.now, onApprovalRequested: this.onApprovalRequested },
        context, targetId, 'volume', parameters, `set the volume of ${echo.name} to ${level / 10} out of 10`, approval, process.env.CHAT_CONFIRMATION !== 'off',
      );
      if ('status' in gate) return gate as SpeechReply;
      nonce = gate.nonce;
    }
    let opened;
    try {
      opened = await this.journal.open(context, 'volume', { targetId, parameters }, ['speech:1'], this.now());
    } catch {
      return { status: 'not_dispatched' };
    }
    if (opened.kind !== 'created') return { status: 'rejected', reason: 'approval_invalid' };
    const operationId = opened.record.operationId;
    if (nonce) {
      try { this.journal.linkApproval(nonce, operationId); } catch { /* audit link only */ }
    }
    this.attempts.push(at);
    let outcome: Outcome;
    try {
      const write = () => this.adapter.setVolume(echo.serial, level);
      const response = this.urgentVolume ? await this.urgentVolume.explicitVolume(echo.serial, write) : await write();
      outcome = response ? normalizeWrite(response, (body) => {
        if (isRecord(body) && ((Array.isArray(body.errors) && body.errors.length > 0) || body.success === false)) return { status: 'failed' };
        return { status: 'accepted' };
      }) : { status: 'not_dispatched' };
    } catch {
      outcome = { status: 'unknown' };
    }
    try { await this.journal.end(operationId, outcome, this.now()); } catch { /* recovery reports unknown */ }
    return { status: outcome.status, operationId, level };
  }
}

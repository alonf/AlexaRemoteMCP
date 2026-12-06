import { createHash } from 'node:crypto';
import { type ApprovalInput, type ApprovalRefusal, type GateReply, gateApproval } from './approval-gate.js';
import type { ApprovalSigner } from './approval.js';
import { normalizeWrite, type Outcome, type OutcomeStatus } from './outcomes.js';
import type { AlexaPort } from './ports.js';
import type { Catalog, SpeakerFlags } from './catalog.js';
import type { OperationContext, SqliteJournal } from './sqlite-journal.js';
import { urgentSpeechDelay, type UrgentVolume } from './urgent-volume.js';
import type { AllEchoTarget } from './all-echo-announcement-store.js';
import type { SpeechPermission, SpeechPermissionMode } from './standing-grant-store.js';

export type SpeakPolicy = 'off' | 'approve' | 'allow';
export const MAX_SPEECH_CHARS = 250;
export const DEFAULT_VOLUME_MAX = 70;
export const SPEECH_LIMIT = { count: 5, windowMs: 10 * 60_000 };
export const SHARED_SPEECH_LIMIT = 2;
export const SPEECH_429_COOLDOWN_MS = 60_000;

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
  members?: Echo[];
  invalidGroup?: boolean;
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
      clientPermission?: (context: OperationContext, echo: Echo, action: SpeechPermission) => SpeechPermissionMode;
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
    if (this.settings.catalog?.().get(echo.serial)?.disabled) return false;
    if (this.flagged()) return this.flags(echo)?.[use] === true;
    const { targets } = this.settings;
    return targets.includes('*') || targets.some((t) => t.toLowerCase() === echo.name.toLowerCase() || t === echo.serial);
  }

  private masterDisabled(principal: string, echo: Echo): boolean {
    try { return this.settings.masterDisabled?.(principal, echo) ?? false; }
    catch { return true; }
  }

  private clientMode(context: OperationContext, echo: Echo, action: SpeechPermission): SpeechPermissionMode {
    try { return this.settings.clientPermission?.(context, echo, action) ?? 'inherit'; }
    catch { return 'off'; }
  }

  private groupMembers(body: unknown, targets: Echo[], echoes: Echo[]): Echo[] | undefined {
    if (!isRecord(body) || !Array.isArray(body.devices)) return undefined;
    const raw = body.devices.filter(isRecord);
    const members: Echo[] = [];
    for (const target of targets) {
      const matches = raw.filter((item) => item.serialNumber === target.serial);
      if (matches.length !== 1) return undefined;
      const item = matches[0]!;
      const group = item.isMultiroomDevice === true || item.deviceFamily === 'WHA'
        || (Array.isArray(item.clusterMembers) && item.clusterMembers.length > 0);
      if (!group) continue;
      if (!Array.isArray(item.clusterMembers) || item.clusterMembers.length === 0) return undefined;
      const ids = item.clusterMembers.map((member: unknown) =>
        typeof member === 'string' ? member : isRecord(member) && typeof member.serialNumber === 'string' ? member.serialNumber : '');
      if (new Set(ids).size !== ids.length) return undefined;
      for (const id of ids) {
        const found = echoes.filter((echo) => echo.serial === id);
        const memberRaw = raw.filter((candidate) => candidate.serialNumber === id);
        if (found.length !== 1 || memberRaw.length !== 1 || memberRaw[0]!.isMultiroomDevice === true
          || memberRaw[0]!.deviceFamily === 'WHA'
          || (Array.isArray(memberRaw[0]!.clusterMembers) && memberRaw[0]!.clusterMembers.length > 0)) return undefined;
        members.push(found[0]!);
      }
    }
    return members;
  }

  async speakers(): Promise<Speaker[]> {
    if (this.settings.policy === 'off') return [];
    const echoes = echoesOf(await this.adapter.echoDevices());
    return echoes.filter((e) => this.allowed(e) || this.allowed(e, 'volume')).map((e) => ({ name: e.name, online: e.online }));
  }

  // Read-only: the volume Alexa reports for one allowed Echo, as an Alexa level 0-10. No approval, nothing is journaled.
  async getVolume(
    context: OperationContext,
    request: { device: string },
  ): Promise<{ status: 'ok'; levelAlexa: number; fetchedAt: string }
    | { status: 'unavailable' | 'rejected'; reason?: SpeechRefusal }> {
    if (this.settings.policy === 'off') return { status: 'rejected', reason: 'speech_off' };
    let echoes: Echo[];
    let inventory: unknown;
    try {
      inventory = await this.adapter.echoDevices();
      echoes = echoesOf(inventory);
    } catch { return { status: 'unavailable' }; }
    const name = request.device.trim().toLowerCase();
    const serialMatches = name ? echoes.filter((e) => e.serial.toLowerCase() === name) : [];
    const echo = serialMatches.length === 1
      ? (this.allowed(serialMatches[0]!, 'volume') ? serialMatches[0] : undefined)
      : serialMatches.length > 1 ? undefined
        : name ? echoes.find((e) => this.allowed(e, 'volume') && e.name.toLowerCase() === name) : undefined;
    if (!echo) return { status: 'rejected', reason: 'target_not_allowed' };
    const members = this.groupMembers(inventory, [echo], echoes);
    if (!members) return { status: 'rejected', reason: 'target_not_allowed' };
    const protectedTargets = [...new Map([echo, ...members].map((target) => [target.serial, target])).values()];
    if (protectedTargets.some((target) => !target.online)) return { status: 'rejected', reason: 'device_offline' };
    if (protectedTargets.some((target) => this.masterDisabled(context.principal, target)
      || !this.allowed(target, 'volume') || this.clientMode(context, target, 'volume') === 'off')) {
      return { status: 'rejected', reason: 'target_not_allowed' };
    }
    try {
      const volume = await this.adapter.mediaVolume(echo.serial);
      if (volume.status !== 'available') return { status: 'unavailable' };
      return { status: 'ok', levelAlexa: Math.round(volume.level / 10), fetchedAt: volume.fetchedAt };
    } catch {
      return { status: 'unavailable' };
    }
  }

  async permissionInventory(): Promise<Echo[]> {
    const body = await this.adapter.echoDevices();
    if (!isRecord(body) || !Array.isArray(body.devices) || body.devices.length > 500) throw new Error('Speaker inventory unavailable');
    const echoes = echoesOf(body);
    if (echoes.length !== body.devices.length || new Set(echoes.map((echo) => echo.serial.toLowerCase())).size !== echoes.length) {
      throw new Error('Ambiguous speaker inventory');
    }
    return echoes.map((echo) => {
      const members = this.groupMembers(body, [echo], echoes);
      return members ? { ...echo, members } : { ...echo, invalidGroup: true };
    });
  }

  permissionStatus(context: OperationContext, echo: Echo, action: SpeechPermission): { status: string; reason: string } {
    if (echo.invalidGroup && action !== 'urgent') return { status: 'Off', reason: 'Speaker group membership is unavailable or invalid.' };
    const assessments = [echo, ...(action === 'urgent' ? [] : echo.members ?? [])].map((target) => ({
      ...this.individualPermissionStatus(context, target, action), name: target.name,
    }));
    for (const status of ['Off', 'Offline', 'Ask']) {
      const match = assessments.find((assessment) => assessment.status === status);
      if (match) return { status: match.status, reason: match.name === echo.name ? match.reason : `${match.name}: ${match.reason}` };
    }
    return { status: assessments[0]!.status, reason: assessments[0]!.reason };
  }

  private individualPermissionStatus(context: OperationContext, echo: Echo, action: SpeechPermission): { status: string; reason: string } {
    if (this.settings.policy === 'off') return { status: 'Off', reason: 'Speech is disabled for the bridge.' };
    if (!this.allowed(echo, action === 'volume' ? 'volume' : 'announce')) {
      return { status: 'Off', reason: 'Owner-wide device restrictions block this action.' };
    }
    if (this.masterDisabled(context.principal, echo)) return { status: 'Off', reason: 'Master Disabled blocks this device.' };
    const mode = this.clientMode(context, echo, action);
    if (mode === 'off') return { status: 'Off', reason: 'This connection is restricted on this target.' };
    if (action === 'urgent' && this.clientMode(context, echo, 'announce') === 'off') {
      return { status: 'Off', reason: 'This connection cannot announce on this target.' };
    }
    if (action === 'urgent' && (!(this.settings.urgentReasons?.length)
      || (this.flagged() && this.flags(echo)?.urgent !== true))) {
      return { status: 'Off', reason: 'Owner-wide urgent bypass is not enabled for this target.' };
    }
    if (!echo.online) return { status: 'Offline', reason: 'Alexa reports this device offline.' };
    if (mode === 'ask' || (action !== 'urgent' && mode === 'inherit' && this.settings.policy === 'approve')) {
      return { status: 'Ask', reason: 'An approval is required for this connection.' };
    }
    return { status: 'Allowed', reason: action === 'urgent'
      ? 'Only configured urgent reasons can bypass approval.'
      : 'Allowed by the connection setting and owner-wide restrictions.' };
  }

  scheduledPermissionStatus(principal: string, echo: Echo, destination: boolean, granted: boolean): { status: string; reason: string } {
    if (this.settings.policy === 'off') return { status: 'Off', reason: 'Speech is disabled for the bridge.' };
    if (!destination) return { status: 'Off', reason: 'Owner restrictions or unavailable group membership block scheduling.' };
    const targets = echo.members?.length ? echo.members : [echo];
    if (targets.some((target) => this.masterDisabled(principal, target))) {
      return { status: 'Off', reason: 'Master Disabled blocks a destination speaker.' };
    }
    if (targets.some((target) => !target.online)) return { status: 'Offline', reason: 'A destination speaker is offline.' };
    return granted
      ? { status: 'Allowed', reason: 'A standing scheduled-announcement grant covers this exact destination.' }
      : { status: 'Ask', reason: 'An exact scheduled announcement requires owner approval.' };
  }

  async scheduledGrantTargets(): Promise<{ targets: Array<{ id: string; name: string }>; complete: boolean }> {
    const destinations = await this.scheduledDestinations();
    return { targets: destinations.map(({ id, name }) => ({ id, name })), complete: true };
  }

  async scheduledDestinations(): Promise<Array<{ id: string; serial: string; name: string; members: string[] }>> {
    return this.scheduledDestinationsFrom(await this.adapter.echoDevices());
  }

  async allEchoTargets(principal: string, client?: string): Promise<{ included: AllEchoTarget[]; excluded: AllEchoTarget[] }> {
    return this.allEchoTargetsFrom(principal, await this.adapter.echoDevices(), client);
  }

  allEchoTargetsFrom(principal: string, body: unknown, client?: string): { included: AllEchoTarget[]; excluded: AllEchoTarget[] } {
    if (!isRecord(body) || !Array.isArray(body.devices) || body.devices.length > 500) throw new Error('Speaker inventory unavailable');
    const echoes = echoesOf(body);
    if (echoes.length !== body.devices.length || new Set(echoes.map((echo) => echo.serial.toLowerCase())).size !== echoes.length) {
      throw new Error('Ambiguous speaker inventory');
    }
    const included: AllEchoTarget[] = [];
    const excluded: AllEchoTarget[] = [];
    for (let index = 0; index < echoes.length; index += 1) {
      const echo = echoes[index]!;
      const raw = body.devices[index];
      if (!isRecord(raw)) throw new Error('Invalid speaker inventory');
      const group = raw.isMultiroomDevice === true || raw.deviceFamily === 'WHA'
        || (Array.isArray(raw.clusterMembers) && raw.clusterMembers.length > 0);
      const individual = !group && raw.deviceFamily === 'ECHO';
      let reason: string | undefined;
      if (group) reason = 'speaker_group';
      else if (!individual) reason = 'speaker_type_unknown';
      else if (this.settings.policy === 'off') reason = 'speech_off';
      else if (!this.allowed(echo)) reason = 'owner_restricted';
      else if (this.masterDisabled(principal, echo)) reason = 'master_disabled';
      else if (client && this.clientMode({ principal, client }, echo, 'announce') === 'off') reason = 'assistant_restricted';
      else if (!echo.online) reason = 'offline';
      const target = { id: echo.serial, name: echo.name, ...(reason ? { reason } : {}) };
      (reason ? excluded : included).push(target);
    }
    return { included, excluded };
  }

  private scheduledDestinationsFrom(body: unknown): Array<{ id: string; serial: string; name: string; members: string[] }> {
    if (this.settings.policy === 'off') throw new Error('Speech disabled');
    if (!isRecord(body) || !Array.isArray(body.devices)) throw new Error('Incomplete speaker inventory');
    const echoes = echoesOf(body);
    if (echoes.length !== body.devices.length || new Set(echoes.map((echo) => echo.serial)).size !== echoes.length) {
      throw new Error('Invalid speaker inventory');
    }
    const byId = new Map(echoes.map((echo) => [echo.serial, echo]));
    const rawById = new Map(body.devices.map((item) => [isRecord(item) ? item.serialNumber : undefined, item]));
    const result: Array<{ id: string; serial: string; name: string; members: string[] }> = [];
    for (const raw of body.devices) {
      if (!isRecord(raw) || typeof raw.serialNumber !== 'string') throw new Error('Invalid speaker inventory');
      const echo = byId.get(raw.serialNumber);
      if (!echo || !this.allowed(echo)) continue;
      if (!Array.isArray(raw.clusterMembers)) throw new Error('Speaker group membership unavailable');
      const members = raw.clusterMembers.map((member: unknown) =>
        typeof member === 'string' ? member : isRecord(member) && typeof member.serialNumber === 'string' ? member.serialNumber : '');
      if ((raw.isMultiroomDevice === true || raw.deviceFamily === 'WHA') && members.length === 0) {
        throw new Error('Speaker group membership unavailable');
      }
      if (members.length > 0) {
        if (new Set(members).size !== members.length || members.some((member) => !member || !byId.has(member))) {
          throw new Error('Invalid speaker group');
        }
        if (members.some((member) => {
          const entry = rawById.get(member);
          return !isRecord(entry) || !Array.isArray(entry.clusterMembers) || entry.clusterMembers.length > 0
            || entry.isMultiroomDevice === true || entry.deviceFamily === 'WHA';
        })) throw new Error('Nested speaker groups are unsupported');
        if (members.some((member) => !this.allowed(byId.get(member)!))) continue;
      }
      const sorted = members.sort();
      result.push({
        id: sorted.length ? `group:${digest(JSON.stringify([echo.serial, sorted]))}` : echo.serial,
        serial: echo.serial, name: echo.name,
        members: sorted.length ? sorted : [echo.serial],
      });
    }
    return result;
  }

  scheduledTargetsMatch(body: unknown, scopes: string[], targets: string[], everywhere: boolean): boolean {
    const destinations = this.scheduledDestinationsFrom(body);
    const selected = scopes.map((scope) => destinations.find((item) => item.id === scope));
    const members = [...new Set(selected.flatMap((item) => item?.members ?? []))].sort();
    const all = destinations.filter((item) => item.members.length === 1 && item.members[0] === item.id)
      .map((item) => item.id).sort();
    return !selected.some((item) => !item) && JSON.stringify(members) === JSON.stringify(targets)
      && (!everywhere || JSON.stringify(all) === JSON.stringify(scopes));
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
    return this.sayInternal(context, request, approval);
  }

  async sayScheduled(
    context: OperationContext,
    request: { text: string; devices: string[] },
    authorized: (inventory: unknown, beginDispatch: boolean) => boolean,
    validateInventoryEarly = false,
  ): Promise<SpeechReply> {
    return this.sayInternal(context, { ...request, mode: 'announce' }, { canElicit: false }, authorized, validateInventoryEarly);
  }

  private async sayInternal(
    context: OperationContext,
    request: { text: unknown; mode: 'speak' | 'announce'; devices: string[]; reason?: unknown },
    approval: ApprovalInput,
    scheduledAuthorization?: (inventory: unknown, beginDispatch: boolean) => boolean,
    validateInventoryEarly = false,
  ): Promise<SpeechReply> {
    if (this.settings.policy === 'off') return { status: 'rejected', reason: 'speech_off' };
    const text = cleanText(request.text);
    if (!text) return { status: 'rejected', reason: 'invalid_text' };
    const wanted = [...new Set(request.devices.map((d) => d.trim().toLowerCase()).filter(Boolean))];
    if (wanted.length === 0 || (request.mode === 'speak' && wanted.length !== 1)) return { status: 'rejected', reason: 'target_not_allowed' };

    let echoes: Echo[];
    let inventory: unknown;
    try {
      inventory = await this.adapter.echoDevices();
      echoes = echoesOf(inventory);
    } catch {
      return { status: 'not_dispatched' };
    }
    if (scheduledAuthorization && validateInventoryEarly) {
      try { if (!scheduledAuthorization(inventory, false)) return { status: 'not_dispatched' }; }
      catch { return { status: 'not_dispatched' }; }
    }
    const chosen = wanted.map((name) => {
      const bySerial = echoes.filter((e) => e.serial.toLowerCase() === name);
      if (bySerial.length > 1) return undefined;
      if (bySerial.length === 1) return this.allowed(bySerial[0]!) ? bySerial[0] : undefined;
      return echoes.find((e) => this.allowed(e) && e.name.toLowerCase() === name);
    });
    // Unknown and disallowed devices get the same answer.
    if (chosen.some((e) => e === undefined)) return { status: 'rejected', reason: 'target_not_allowed' };
    const targets = [...new Map((chosen as Echo[]).map((e) => [e.serial, e])).values()];
    const reason = typeof request.reason === 'string' ? request.reason.trim().toLowerCase() : '';
    // Preserve the established direct-target emergency path; ordinary group sends freeze their members.
    const directUrgent = !scheduledAuthorization && reason !== '' && (this.settings.urgentReasons ?? []).includes(reason)
      && (!this.flagged() || targets.every((echo) => this.flags(echo)?.urgent === true))
      && targets.every((echo) => !['off', 'ask'].includes(this.clientMode(context, echo, 'urgent')));
    const groupMembers = directUrgent ? [] : this.groupMembers(inventory, targets, echoes);
    if (!groupMembers) return { status: 'rejected', reason: 'target_not_allowed' };
    const protectedTargets = [...new Map([...targets, ...groupMembers].map((e) => [e.serial, e])).values()];
    if (protectedTargets.some((e) => !e.online)) return { status: 'rejected', reason: 'device_offline' };
    if (protectedTargets.some((echo) => !this.allowed(echo))) return { status: 'rejected', reason: 'target_not_allowed' };
    if (protectedTargets.some((echo) => this.masterDisabled(context.principal, echo))) {
      return { status: 'rejected', reason: 'master_disabled' };
    }
    if (!scheduledAuthorization && protectedTargets.some((echo) => this.clientMode(context, echo, 'announce') === 'off')) {
      return { status: 'rejected', reason: 'target_not_allowed' };
    }
    const at = this.now().getTime();
    const urgentEligible = reason !== '' && (this.settings.urgentReasons ?? []).includes(reason)
      && (!this.flagged() || protectedTargets.every((e) => this.flags(e)?.urgent === true));
    const urgent = urgentEligible
      && protectedTargets.every((echo) => !['off', 'ask'].includes(this.clientMode(context, echo, 'urgent')));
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
    const targetId = `speech:${digest(groupMembers.length
      ? JSON.stringify(protectedTargets.map((echo) => echo.serial).sort()) : serials.join('|'))}`;
    const parameters = { text, mode: request.mode };
    let nonce: string | undefined;
    if (scheduledAuthorization) {
      try { if (!scheduledAuthorization(inventory, false)) return { status: 'not_dispatched' }; }
      catch { return { status: 'not_dispatched' }; }
    } else if (!urgent && protectedTargets.some((echo) => {
      const mode = this.clientMode(context, echo, 'announce');
      return mode === 'ask' || (mode === 'inherit' && this.settings.policy === 'approve')
        || (urgentEligible && this.clientMode(context, echo, 'urgent') === 'ask');
    })) {
      const names = protectedTargets.map((e) => e.name).join(', ');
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

    if (protectedTargets.some((echo) => !this.allowed(echo)) || (!scheduledAuthorization && protectedTargets.some((echo) => {
      const mode = this.clientMode(context, echo, 'announce');
      return mode === 'off' || (!urgent && !nonce && (mode === 'ask' || (mode === 'inherit' && this.settings.policy === 'approve')
        || (urgentEligible && this.clientMode(context, echo, 'urgent') === 'ask')));
    }))) {
      try { await this.journal.end(operationId, { status: 'not_dispatched' }, this.now()); } catch { /* journal unavailable */ }
      return { status: 'rejected', reason: 'target_not_allowed', operationId };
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
          && protectedTargets.every((targetEcho) => !['off', 'ask'].includes(this.clientMode(context, targetEcho, 'volume')))
          ? Math.min(flags.urgentVolume ?? 70, flags.volumeMax ?? this.settings.volumeMax ?? DEFAULT_VOLUME_MAX, this.settings.volumeMax ?? DEFAULT_VOLUME_MAX)
          : undefined;
        return this.urgentVolume?.prepare(echo.serial, target, operationId, urgentSpeechDelay(text),
          () => protectedTargets.every((targetEcho) => !this.masterDisabled(context.principal, targetEcho)
            && this.allowed(targetEcho) && this.clientMode(context, targetEcho, 'announce') !== 'off'
            && !['off', 'ask'].includes(this.clientMode(context, targetEcho, 'urgent')))
            && protectedTargets.every((targetEcho) => !['off', 'ask'].includes(this.clientMode(context, targetEcho, 'volume'))));
      }))
      : [];
    const recoveryIds = preparation.flatMap((item) => item.status === 'fulfilled' && item.value ? [item.value] : []);
    const failedPreparation = preparation.some((item) => item.status === 'rejected');
    let groupChanged = false;
    if (groupMembers.length) {
      try {
        const currentInventory = await this.adapter.echoDevices();
        const currentEchoes = echoesOf(currentInventory);
        const currentTargets = targets.map((target) => currentEchoes.find((echo) => echo.serial === target.serial));
        if (currentTargets.some((echo) => !echo)) groupChanged = true;
        else {
          const currentMembers = this.groupMembers(currentInventory, currentTargets as Echo[], currentEchoes);
          const currentProtected = [...new Map([...(currentTargets as Echo[]), ...(currentMembers ?? [])]
            .map((echo) => [echo.serial, echo])).values()];
          groupChanged = !currentMembers || currentProtected.length !== protectedTargets.length
            || currentProtected.some((echo) => !echo.online || !protectedTargets.some((previous) =>
              previous.serial === echo.serial && previous.deviceType === echo.deviceType));
        }
      } catch { groupChanged = true; }
    }
    const targetBlocked = groupChanged || protectedTargets.some((echo) => !this.allowed(echo))
      || (!scheduledAuthorization && protectedTargets.some((echo) => {
        const mode = this.clientMode(context, echo, 'announce');
        return mode === 'off' || (!urgent && !nonce && (mode === 'ask' || (mode === 'inherit' && this.settings.policy === 'approve')
          || (urgentEligible && this.clientMode(context, echo, 'urgent') === 'ask')))
          || (urgent && ['off', 'ask'].includes(this.clientMode(context, echo, 'urgent')));
      }));
    if (!failedPreparation && (targetBlocked || protectedTargets.some((echo) => this.masterDisabled(context.principal, echo)))) {
      this.urgentVolume?.cancelUnsentSpeech(recoveryIds, operationId);
      try { await this.journal.end(operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recovery reports unknown */ }
      return { status: 'rejected', reason: targetBlocked ? 'target_not_allowed' : 'master_disabled', operationId };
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
    if (scheduledAuthorization) {
      try {
        if (!scheduledAuthorization(inventory, true)) {
          await this.journal.end(operationId, { status: 'not_dispatched' }, this.now());
          return { status: 'not_dispatched', operationId };
        }
      } catch {
        try { await this.journal.end(operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recovery reports unknown */ }
        return { status: 'not_dispatched', operationId };
      }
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
    let inventory: unknown;
    try {
      inventory = await this.adapter.echoDevices();
      echoes = echoesOf(inventory);
    } catch {
      return { status: 'not_dispatched' };
    }
    const serialMatches = name ? echoes.filter((e) => e.serial.toLowerCase() === name) : [];
    const echo = serialMatches.length === 1
      ? (this.allowed(serialMatches[0]!, 'volume') ? serialMatches[0] : undefined)
      : serialMatches.length > 1 ? undefined
        : name ? echoes.find((e) => this.allowed(e, 'volume') && e.name.toLowerCase() === name) : undefined;
    if (!echo) return { status: 'rejected', reason: 'target_not_allowed' };
    const members = this.groupMembers(inventory, [echo], echoes);
    if (!members) return { status: 'rejected', reason: 'target_not_allowed' };
    const protectedTargets = [...new Map([echo, ...members].map((target) => [target.serial, target])).values()];
    const level = Math.min(request.level, this.settings.volumeMax ?? DEFAULT_VOLUME_MAX,
      ...protectedTargets.map((target) => this.flags(target)?.volumeMax ?? this.settings.volumeMax ?? DEFAULT_VOLUME_MAX));
    if (protectedTargets.some((target) => !target.online)) return { status: 'rejected', reason: 'device_offline' };
    if (protectedTargets.some((target) => this.masterDisabled(context.principal, target))) return { status: 'rejected', reason: 'master_disabled' };
    if (protectedTargets.some((target) => !this.allowed(target, 'volume') || this.clientMode(context, target, 'volume') === 'off')) {
      return { status: 'rejected', reason: 'target_not_allowed' };
    }
    const at = this.now().getTime();
    if (this.overLimit(at)) return { status: 'rejected', reason: 'rate_limited' };

    const targetId = `speech:${digest(members.length ? JSON.stringify(protectedTargets.map((target) => target.serial).sort()) : echo.serial)}`;
    const parameters = { level };
    let nonce: string | undefined;
    if (protectedTargets.some((target) => {
      const mode = this.clientMode(context, target, 'volume');
      return mode === 'ask' || (mode === 'inherit' && this.settings.policy === 'approve');
    })) {
      const gate: { nonce: string } | GateReply = await gateApproval(
        { signer: this.approvals, journal: this.journal, now: this.now, onApprovalRequested: this.onApprovalRequested },
        context, targetId, 'volume', parameters, `set the volume of ${protectedTargets.map((target) => target.name).join(', ')} to ${level / 10} out of 10`, approval, process.env.CHAT_CONFIRMATION !== 'off',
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
      const write = async () => {
        if (members.length) {
          try {
            const currentInventory = await this.adapter.echoDevices();
            const currentEchoes = echoesOf(currentInventory);
            const currentEcho = currentEchoes.find((target) => target.serial === echo.serial);
            const currentMembers = currentEcho && this.groupMembers(currentInventory, [currentEcho], currentEchoes);
            const current = currentEcho && currentMembers
              ? [...new Map([currentEcho, ...currentMembers].map((target) => [target.serial, target])).values()] : [];
            if (current.length !== protectedTargets.length || current.some((target) => !target.online
              || !protectedTargets.some((previous) => previous.serial === target.serial && previous.deviceType === target.deviceType))) {
              return { status: 'not_dispatched' as const };
            }
          } catch { return { status: 'not_dispatched' as const }; }
        }
        if (protectedTargets.some((target) => {
          const ceiling = Math.min(this.flags(target)?.volumeMax ?? this.settings.volumeMax ?? DEFAULT_VOLUME_MAX,
            this.settings.volumeMax ?? DEFAULT_VOLUME_MAX);
          const mode = this.clientMode(context, target, 'volume');
          return !this.allowed(target, 'volume') || this.masterDisabled(context.principal, target) || level > ceiling
            || mode === 'off' || (!nonce && (mode === 'ask' || (mode === 'inherit' && this.settings.policy === 'approve')));
        })) {
          return { status: 'not_dispatched' as const };
        }
        return this.adapter.setVolume(echo.serial, level);
      };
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

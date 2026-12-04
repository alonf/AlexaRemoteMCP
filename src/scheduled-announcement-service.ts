import { cleanText, type SpeechService } from './speech-service.js';
import type { StandingGrantStore } from './standing-grant-store.js';
import type { ScheduledAnnouncement, ScheduledAnnouncementStore } from './scheduled-announcement-store.js';
import type { OperationContext } from './sqlite-journal.js';

const DELIVERY_WINDOW_MS = 60_000;

export class ScheduledAnnouncementService {
  private timer?: NodeJS.Timeout;
  private readonly inFlight = new Set<string>();
  private closed = false;

  constructor(
    private readonly store: ScheduledAnnouncementStore,
    private readonly grants: StandingGrantStore,
    private readonly speech: SpeechService,
    private readonly now: () => Date = () => new Date(),
    private readonly approvalUrl?: string,
  ) {}

  start(): void {
    if (this.timer || this.closed) throw new Error('Scheduled announcement service already started or closed');
    this.store.recover(this.now());
    this.timer = setInterval(() => { void this.deliver().catch(() => undefined); }, 1000);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
  }

  async schedule(context: OperationContext, input: { text: string; destination: string; dueAt: string }) {
    const text = cleanText(input.text);
    const due = Date.parse(input.dueAt);
    const datePart = input.dueAt.slice(0, 10);
    const dateValue = Date.parse(`${datePart}T00:00:00.000Z`);
    if (!text || !context.client || context.client === 'unknown' || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128
      || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(input.dueAt)
      || !Number.isFinite(due) || !Number.isFinite(dateValue)
      || new Date(dateValue).toISOString().slice(0, 10) !== datePart) return { status: 'rejected', reason: 'invalid_request' };
    const destination = input.destination.trim();
    if (!destination || destination.length > 128) return { status: 'rejected', reason: 'invalid_request' };
    const existing = this.store.retry(context, text, destination, new Date(due).toISOString());
    if (existing) return { status: existing.state, ...('id' in existing ? { id: existing.id } : {}), playback: 'unconfirmed',
      ...(existing.state === 'pending' && this.approvalUrl ? { approvalUrl: this.approvalUrl } : {}) };
    if (due <= this.now().getTime()) return { status: 'rejected', reason: 'invalid_request' };
    const destinations = await this.speech.scheduledDestinations();
    const everywhere = false;
    const selected = destinations.filter((item) => item.name.toLowerCase() === destination.toLowerCase());
    if (selected.length !== 1) return { status: 'rejected', reason: 'invalid_or_unavailable_target' };
    const scopes = selected.map((item) => item.id).sort();
    const targets = [...new Set(selected.flatMap((item) => item.members))].sort();
    const targetNames = targets.map((target) => {
      const speaker = destinations.find((item) => item.id === target);
      return speaker?.name ?? 'Unavailable speaker';
    });
    const grant = this.grants.scheduledAnnouncementGrant(context.principal, context.client, scopes, everywhere);
    const request = {
      context, text, destination, scopes, targets, targetNames, everywhere, dueAt: new Date(due).toISOString(),
      ...(grant ? { grantId: grant.id, grantRevision: grant.revision } : {}),
    };
    const result = this.store.create(request, grant !== undefined, this.now());
    return { status: result.state, ...('id' in result ? { id: result.id } : {}), playback: 'unconfirmed',
      ...(result.state === 'pending' && this.approvalUrl ? { approvalUrl: this.approvalUrl } : {}) };
  }

  status(context: OperationContext) { return this.store.status(context) ?? { state: 'not_found' }; }

  async deliver(): Promise<void> {
    if (this.closed) return;
    const jobs = this.store.due(this.now(), DELIVERY_WINDOW_MS).filter(({ id }) => !this.inFlight.has(id));
    for (const { id } of jobs) this.inFlight.add(id);
    await Promise.allSettled(jobs.map(async ({ id, request }) => {
      try { await this.deliverOne(id, request); }
      finally { this.inFlight.delete(id); }
    }));
  }

  private async deliverOne(id: string, request: ScheduledAnnouncement): Promise<void> {
    let begun = false;
    let targetChanged = false;
    let authorizationMissing = false;
    const late = () => this.now().getTime() - Date.parse(request.dueAt) > DELIVERY_WINDOW_MS;
    const authorized = (inventory: unknown, beginDispatch: boolean) => {
      if (this.closed || !this.store.preparing(id)) return false;
      const delay = this.now().getTime() - Date.parse(request.dueAt);
      if (delay < 0 || delay > DELIVERY_WINDOW_MS) return false;
      if (!this.speech.scheduledTargetsMatch(inventory, request.scopes, request.targets, request.everywhere)) {
        targetChanged = true;
        return false;
      }
      const grant = request.grantId && this.grants.scheduledAnnouncementGrant(
        request.context.principal, request.context.client, request.scopes, request.everywhere);
      if (request.grantId ? !grant || grant.id !== request.grantId || grant.revision !== request.grantRevision
        : !this.store.hasOwnerApproval(id)) {
        authorizationMissing = true;
        return false;
      }
      if (beginDispatch) {
        begun = this.store.beginDispatch(id);
        return begun;
      }
      return true;
    };
    let expiryTimer: NodeJS.Timeout | undefined;
    try {
      const expiry = new Promise<undefined>((resolve) => {
        const remaining = Date.parse(request.dueAt) + DELIVERY_WINDOW_MS - this.now().getTime();
        expiryTimer = setTimeout(() => { if (!begun) resolve(undefined); }, Math.max(0, remaining) + 1_000);
        expiryTimer.unref();
      });
      const reply = await Promise.race([
        this.speech.sayScheduled(
          { ...request.context, operationKey: `scheduled:${id}` },
          { text: request.text, devices: request.targets }, authorized, true,
        ),
        expiry,
      ]);
      if (!reply) {
        this.store.finish(id, 'missed', false, this.now());
        return;
      }
      const outcome = reply.status === 'accepted' ? 'accepted' : reply.status === 'unknown' ? 'unknown'
        : reply.status === 'failed' ? 'failed' : late() ? 'missed'
          : targetChanged ? 'target_changed' : authorizationMissing ? 'authorization_missing' : 'not_dispatched';
      this.store.finish(id, outcome, begun, this.now());
    } catch {
      this.store.finish(id, begun ? 'unknown' : late() ? 'missed' : 'not_dispatched', begun, this.now());
    } finally {
      if (expiryTimer) clearTimeout(expiryTimer);
    }
  }
}

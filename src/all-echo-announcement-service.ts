import { cleanText, type SpeechService } from './speech-service.js';
import type { AllEchoAnnouncementStore, AllEchoPayload, AllEchoResult, AllEchoTarget } from './all-echo-announcement-store.js';
import type { OperationContext } from './sqlite-journal.js';

const publicTargets = (targets: AllEchoTarget[]) => targets.map(({ name, reason }) => ({ name, ...(reason ? { reason } : {}) }));

export class AllEchoAnnouncementService {
  constructor(
    private readonly store: AllEchoAnnouncementStore,
    private readonly speech: SpeechService,
    private readonly clientName: (client: string) => Promise<string | undefined>,
    private readonly ownerPage: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  recover(): void { this.store.recover(this.now()); }

  pending(principal: string) {
    return this.store.pending(principal, this.now()).map(({ id, expiresAt, payload }) => ({
      id, expiresAt, text: payload.text, clientName: payload.clientName,
      clientId: payload.clientId, included: payload.included, excluded: payload.excluded,
    }));
  }
  history(principal: string) {
    return this.store.history(principal).map(({ id, state, expiresAt, payload }) => ({
      id, state, expiresAt, clientName: payload.clientName, clientId: payload.clientId,
      included: payload.included, excluded: payload.excluded, batchStatus: payload.batchStatus, results: payload.results,
      playback: 'unconfirmed',
    }));
  }

  decide(principal: string, id: string, approved: boolean): boolean {
    return this.store.decide(principal, id, approved, this.now());
  }

  private response(state: string, payload: AllEchoPayload) {
    const unresolved = state === 'unknown' || state === 'dispatching'
      ? [...payload.excluded.map((item) => ({ name: item.name, status: 'skipped' as const, reason: item.reason })),
        ...payload.included.map((item) => ({ name: item.name, status: 'uncertain' as const }))] : undefined;
    return {
      status: state, included: publicTargets(payload.included), excluded: publicTargets(payload.excluded),
      ...(payload.batchStatus ? { batchStatus: payload.batchStatus } : {}),
      ...(payload.results || unresolved ? { targets: payload.results ?? unresolved } : {}),
      playback: 'unconfirmed',
    };
  }

  async announce(context: OperationContext, rawText: unknown) {
    const text = cleanText(rawText);
    if (!text || !context.operationKey || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_request' };
    }
    let record = this.store.get(context, text, this.now());
    if (!record) {
      const { included, excluded } = await this.speech.allEchoTargets(context.principal, context.client);
      if (included.length === 0) return { status: 'rejected', reason: 'no_eligible_speakers', included: [], excluded: publicTargets(excluded) };
      const name = await this.clientName(context.client) ?? 'Connected assistant';
      this.store.create(context, text, name, included, excluded, this.now());
      record = this.store.get(context, text, this.now());
      if (!record) throw new Error('All-Echo request unavailable');
    }
    if (record.state === 'key_conflict') return { status: 'key_conflict' };
    if (record.state === 'pending') {
      return { ...this.response('owner_approval_required', record.payload), ownerPage: this.ownerPage,
        instructions: 'The owner must review the exact message and included and excluded speakers. Retry this exact request with the same operation key after approval.' };
    }
    if (record.state !== 'approved') return this.response(record.state, record.payload);

    const current = await this.speech.allEchoTargets(context.principal, context.client);
    const eligible = new Set(current.included.map((item) => item.id));
    const reasons = new Map(current.excluded.map((item) => [item.id, item.reason ?? 'unavailable']));
    const send = record.payload.included.filter((item) => eligible.has(item.id));
    const skipped: AllEchoResult[] = [
      ...record.payload.excluded.map((item) => ({ name: item.name, status: 'skipped' as const, ...(item.reason ? { reason: item.reason } : {}) })),
      ...record.payload.included.filter((item) => !eligible.has(item.id))
        .map((item) => ({ name: item.name, status: 'skipped' as const, reason: reasons.get(item.id) ?? 'unavailable' })),
    ];
    const claimed = this.store.claim(context, text, this.now());
    if (!claimed) return { status: 'not_dispatched' };
    let batchStatus = 'not_dispatched';
    let results = skipped;
    try {
      if (send.length > 0) {
        const ids = new Set(send.map((item) => item.id));
        const reply = await this.speech.sayScheduled(
          { ...context, operationKey: this.store.operationKey(context) }, { text, devices: [...ids] },
          (inventory) => {
            const available = new Set(this.speech.allEchoTargetsFrom(context.principal, inventory, context.client).included.map((item) => item.id));
            return [...ids].every((id) => available.has(id));
          },
        );
        batchStatus = reply.status;
        const targetStatus: AllEchoResult['status'] = reply.status === 'failed' ? 'failed' : reply.status === 'accepted' || reply.status === 'unknown'
          ? 'uncertain' : 'skipped';
        results = [...skipped, ...send.map((item) => ({
          name: item.name, status: targetStatus, ...(targetStatus === 'skipped' ? { reason: reply.reason ?? reply.status } : {}),
        }))];
      }
      if (!this.store.finish(context, batchStatus, results)) return { status: 'unknown', playback: 'unconfirmed' };
      return this.response('completed', { ...claimed, batchStatus, results });
    } catch {
      results = [...skipped, ...send.map((item) => ({ name: item.name, status: 'uncertain' as const }))];
      try { this.store.finish(context, 'unknown', results); } catch { /* a retry must not dispatch again */ }
      return { status: 'unknown', batchStatus: 'unknown', targets: results, playback: 'unconfirmed' };
    }
  }
}

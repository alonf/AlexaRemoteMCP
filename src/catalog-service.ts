import { type ApprovalInput, type ApprovalRefusal, gateApproval, type GateReply } from './approval-gate.js';
import type { ApprovalSigner } from './approval.js';
import { type Catalog, type CatalogStore, parseCatalog, serializeCatalog } from './catalog.js';
import type { BackupFn } from './catalog-backup.js';
import type { OperationContext, SqliteJournal } from './sqlite-journal.js';

export const MAX_CHANGES = 20;

export interface CatalogChange {
  set?: Record<string, unknown>;
  remove?: string[];
}

export interface CatalogReply {
  status: 'saved' | 'rejected' | 'not_dispatched' | 'approval_required';
  reason?: ApprovalRefusal | 'invalid_change' | 'too_many_changes' | 'no_change' | 'backup_failed' | 'catalog_changed';
  detail?: string;
  approval?: { inputRequests: Record<string, unknown>; requestState: string };
  count?: number;
  revision?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const patchFields = new Set(['category', 'group', 'groupKind', 'members', 'description', 'room', 'floor', 'disabled', 'operations', 'speaker', 'personalNotifications']);
const speakerFields = new Set(['announce', 'urgent', 'volume', 'volumeMax', 'urgentBoost', 'urgentVolume', 'features']);

// Sorted so the same change always has the same digest, whatever order the client listed it in.
function normalize(change: CatalogChange): { set: Array<[string, unknown]>; remove: string[] } {
  return {
    set: Object.entries(change.set ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    remove: [...new Set(change.remove ?? [])].sort(),
  };
}

const clip = (value: string) => value.replace(/\s+/g, ' ').slice(0, 40);

function summarize(normalized: ReturnType<typeof normalize>): string {
  const sets = normalized.set.map(([id, entry]) => {
    const e = isRecord(entry) ? entry : {};
    return `${clip(id)} as ${clip(String(e.category))}${typeof e.group === 'string' ? ` (${clip(e.group)})` : ''}`;
  });
  const removes = normalized.remove.map(clip);
  return `change the device catalog: ${[sets.length ? `set ${sets.join(', ')}` : '', removes.length ? `remove ${removes.join(', ')}` : ''].filter(Boolean).join('; ')}`;
}

// Catalog edits can widen what an agent may do, so they are never auto-allowed: each one needs the owner's approval.
export class CatalogService {
  constructor(
    private readonly store: CatalogStore,
    private readonly journal: SqliteJournal,
    private readonly signer: ApprovalSigner | undefined,
    private readonly now: () => Date = () => new Date(),
    private readonly backup?: BackupFn,
  ) {}

  onApprovalRequested?: (summary: string) => void;

  read(): Catalog {
    return this.store.get();
  }

  snapshot(): { catalog: Catalog; revision: string } {
    return { catalog: this.store.get(), revision: this.store.revision() };
  }

  private build(change: CatalogChange):
    | { next: Catalog; normalized: ReturnType<typeof normalize>; total: number }
    | { reply: CatalogReply } {
    const normalized = normalize(change);
    const total = normalized.set.length + normalized.remove.length;
    if (total === 0) return { reply: { status: 'rejected', reason: 'no_change' } };
    if (total > MAX_CHANGES) return { reply: { status: 'rejected', reason: 'too_many_changes' } };

    const devices: Record<string, unknown> = Object.fromEntries(this.store.get());
    for (const id of normalized.remove) delete devices[id];
    for (const [id, entry] of normalized.set) devices[id] = entry;
    try {
      return { next: parseCatalog(JSON.stringify({ version: 1, devices })), normalized, total };
    } catch (error) {
      return { reply: { status: 'rejected', reason: 'invalid_change', detail: error instanceof Error ? error.message : 'invalid' } };
    }
  }

  // The pre-edit state must be safely backed up first; if it cannot be, the edit does not happen.
  private async save(next: Catalog, snapshot: Catalog, revision: string, authorize?: () => boolean):
    Promise<{ status: 'saved'; revision: string } | { status: 'backup_failed' | 'not_dispatched' | 'catalog_changed' }> {
    if (this.store.get() !== snapshot || this.store.revision() !== revision) return { status: 'catalog_changed' };
    try {
      await this.backup?.(serializeCatalog(snapshot));
    } catch {
      return { status: 'backup_failed' };
    }
    try {
      if (this.store.get() !== snapshot || this.store.revision() !== revision) return { status: 'catalog_changed' };
      if (authorize && !authorize()) return { status: 'not_dispatched' };
      this.store.replace(next);
    } catch {
      return { status: 'not_dispatched' };
    }
    return { status: 'saved', revision: this.store.revision() };
  }

  private saveReply(outcome: Awaited<ReturnType<CatalogService['save']>>, count: number): CatalogReply {
    if (outcome.status === 'backup_failed' || outcome.status === 'catalog_changed') return { status: 'rejected', reason: outcome.status };
    return outcome.status === 'saved' ? { status: 'saved', count, revision: outcome.revision } : { status: 'not_dispatched' };
  }

  async update(context: OperationContext, change: CatalogChange, approval: ApprovalInput): Promise<CatalogReply> {
    // Visibility is the owner's decision: an agent can neither see, edit nor toggle a disabled device.
    const { catalog: current, revision } = this.snapshot();
    const touched = [...Object.keys(change.set ?? {}), ...(change.remove ?? [])];
    const flagged = Object.values(change.set ?? {}).some((entry) => isRecord(entry) && (entry.disabled !== undefined || entry.speaker !== undefined || entry.personalNotifications !== undefined));
    const ownerMetadata = Object.values(change.set ?? {}).some((entry) => isRecord(entry)
      && (Object.hasOwn(entry, 'room') || Object.hasOwn(entry, 'floor')))
      || (change.remove ?? []).some((id) => current.get(id)?.room !== undefined || current.get(id)?.floor !== undefined);
    if (flagged || ownerMetadata || touched.some((id) => current.get(id)?.disabled || current.get(id)?.speaker !== undefined || current.get(id)?.personalNotifications !== undefined)) {
      return { status: 'rejected', reason: 'invalid_change', detail: 'not editable through MCP' };
    }
    const set = change.set && Object.fromEntries(Object.entries(change.set).map(([id, entry]) => {
      if (!isRecord(entry)) return [id, entry];
      const previous = current.get(id);
      return [id, {
        ...entry,
        ...(previous?.room === undefined ? {} : { room: previous.room }),
        ...(previous?.floor === undefined ? {} : { floor: previous.floor }),
      }];
    }));
    const built = this.build({ ...change, ...(set ? { set } : {}) });
    if ('reply' in built) return built.reply;
    const gate = await gateApproval(
      { signer: this.signer, journal: this.journal, now: this.now, onApprovalRequested: this.onApprovalRequested },
      context, 'catalog', 'catalog-edit', built.normalized, summarize(built.normalized), approval,
    );
    if ('status' in gate) return gate as GateReply as CatalogReply;
    return this.saveReply(await this.save(built.next, current, revision), built.total);
  }

  // For the owner's signed-in admin page, where being signed in is the approval.
  async adminEdit(change: CatalogChange, expectedRevision?: string): Promise<CatalogReply> {
    const { catalog: snapshot, revision } = this.snapshot();
    if (expectedRevision !== undefined && expectedRevision !== revision) return { status: 'rejected', reason: 'catalog_changed' };
    const built = this.build(change);
    if ('reply' in built) return built.reply;
    return this.saveReply(await this.save(built.next, snapshot, revision), built.total);
  }

  async adminPatch(patches: Record<string, unknown>, expectedRevision: string): Promise<CatalogReply> {
    const { catalog: snapshot, revision } = this.snapshot();
    if (revision !== expectedRevision) return { status: 'rejected', reason: 'catalog_changed' };
    const entries = Object.entries(patches);
    if (!entries.length || entries.length > MAX_CHANGES) return { status: 'rejected', reason: entries.length ? 'too_many_changes' : 'no_change' };
    const set: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [id, patch] of entries) {
      if (!isRecord(patch) || !Object.keys(patch).length || Object.keys(patch).some((field) => !patchFields.has(field))) {
        return { status: 'rejected', reason: 'invalid_change' };
      }
      const entry: Record<string, unknown> = { category: 'other', ...snapshot.get(id) };
      for (const [field, value] of Object.entries(patch)) {
        if (field === 'speaker' && isRecord(value)) {
          if (Object.keys(value).some((key) => !speakerFields.has(key))) return { status: 'rejected', reason: 'invalid_change' };
          const speaker: Record<string, unknown> = { ...snapshot.get(id)?.speaker };
          for (const [key, flag] of Object.entries(value)) {
            if (flag === null) delete speaker[key]; else speaker[key] = flag;
          }
          entry.speaker = speaker;
        } else if (value === null && field !== 'category') delete entry[field];
        else entry[field] = value;
      }
      set[id] = entry;
    }
    const built = this.build({ set });
    if ('reply' in built) return built.reply;
    return this.saveReply(await this.save(built.next, snapshot, revision), built.total);
  }

  previewOwnerChange(change: CatalogChange):
    | { change: CatalogChange; before: Array<{ id: string; entry: unknown }>; after: Array<{ id: string; entry: unknown }>; snapshot: Catalog }
    | { reply: CatalogReply } {
    const snapshot = this.store.get();
    const built = this.build(change);
    if ('reply' in built) return built;
    const ids = [...new Set([...built.normalized.set.map(([id]) => id), ...built.normalized.remove])].sort();
    const set = Object.fromEntries(built.normalized.set.map(([id]) => [id, built.next.get(id)]));
    const remove = built.normalized.remove.filter((id) => !Object.hasOwn(set, id));
    return {
      change: { ...(Object.keys(set).length ? { set } : {}), ...(remove.length ? { remove } : {}) },
      before: ids.map((id) => ({ id, entry: snapshot.get(id) ?? null })),
      after: ids.map((id) => ({ id, entry: built.next.get(id) ?? null })),
      snapshot,
    };
  }

  async editOwnerChange(change: CatalogChange, snapshot: Catalog, authorize: () => boolean): Promise<CatalogReply> {
    if (this.store.get() !== snapshot) return { status: 'not_dispatched' };
    const revision = this.store.revision();
    const built = this.build(change);
    if ('reply' in built) return built.reply;
    const outcome = await this.save(built.next, snapshot, revision, authorize);
    return outcome.status === 'catalog_changed' ? { status: 'not_dispatched' } : this.saveReply(outcome, built.total);
  }

  async editMetadata(id: string, patch: { room?: string; floor?: string; description?: string }, authorize: () => boolean): Promise<CatalogReply> {
    const snapshot = this.store.get();
    const revision = this.store.revision();
    const entry = snapshot.get(id);
    if (!entry) return { status: 'rejected', reason: 'invalid_change' };
    const built = this.build({ set: { [id]: { ...entry, ...patch } } });
    if ('reply' in built) return built.reply;
    const outcome = await this.save(built.next, snapshot, revision, authorize);
    return outcome.status === 'catalog_changed' ? { status: 'not_dispatched' } : this.saveReply(outcome, 1);
  }

  async adminReplace(text: string, expectedRevision?: string): Promise<CatalogReply> {
    const { catalog: snapshot, revision } = this.snapshot();
    if (expectedRevision !== undefined && revision !== expectedRevision) return { status: 'rejected', reason: 'catalog_changed' };
    let next: Catalog;
    try {
      next = parseCatalog(text);
    } catch (error) {
      return { status: 'rejected', reason: 'invalid_change', detail: error instanceof Error ? error.message : 'invalid' };
    }
    return this.saveReply(await this.save(next, snapshot, revision), next.size);
  }
}


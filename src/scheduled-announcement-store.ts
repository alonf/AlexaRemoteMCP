import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OperationContext } from './sqlite-journal.js';

export interface ScheduledAnnouncement {
  context: OperationContext;
  text: string;
  targets: string[];
  targetNames: string[];
  scopes: string[];
  everywhere: boolean;
  destination: string;
  dueAt: string;
  grantId?: string;
  grantRevision?: number;
}

type State = 'pending' | 'scheduled' | 'preparing' | 'dispatching' | 'accepted' | 'unknown' | 'failed' | 'not_dispatched' | 'authorization_missing' | 'target_changed' | 'missed' | 'declined' | 'cancelled';
const visibleState = (state: State): State => state === 'preparing' ? 'scheduled' : state;
const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60_000;
interface Row {
  id: string;
  owner: string;
  request_key: string;
  request_hash: string;
  due_ms: number;
  state: State;
  sealed: string | null;
  approval: string | null;
}

export class ScheduledAnnouncementStore {
  private readonly sealingKey: Buffer;
  private readonly bindingKey: Buffer;

  constructor(private readonly db: DatabaseSync, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid scheduled announcement key');
    this.sealingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp scheduled announcement encryption', 32));
    this.bindingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp scheduled announcement binding', 32));
    db.exec(`CREATE TABLE IF NOT EXISTS scheduled_announcements (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL, due_ms INTEGER NOT NULL, state TEXT NOT NULL, sealed TEXT, approval TEXT
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS scheduled_announcement_history (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, sealed TEXT NOT NULL, updated_at INTEGER NOT NULL, retain_until INTEGER NOT NULL
    )`);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('SAVEPOINT scheduled_history_change');
    try {
      const result = work();
      this.db.exec('RELEASE scheduled_history_change');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO scheduled_history_change; RELEASE scheduled_history_change');
      throw error;
    }
  }

  private markHistory(id: string, now: Date): void {
    this.db.prepare('UPDATE scheduled_announcement_history SET updated_at = ?, retain_until = ? WHERE id = ?')
      .run(now.getTime(), now.getTime() + HISTORY_RETENTION_MS, id);
  }

  cleanupHistory(now: Date): void {
    this.db.prepare(`DELETE FROM scheduled_announcement_history WHERE retain_until <= ?
      AND id NOT IN (SELECT id FROM scheduled_announcements WHERE state IN ('pending', 'scheduled', 'preparing', 'dispatching'))`).run(now.getTime());
  }

  private digest(value: unknown): string {
    return createHmac('sha256', this.bindingKey).update(JSON.stringify(value)).digest('hex');
  }

  private owner(principal: string): string { return this.digest(['owner', principal]); }
  private key(context: OperationContext): string { return this.digest(['request', context.principal, context.client, context.operationKey]); }
  private aad(row: Pick<Row, 'id' | 'owner' | 'request_key' | 'request_hash' | 'due_ms'>): Buffer {
    return Buffer.from(JSON.stringify([row.id, row.owner, row.request_key, row.request_hash, row.due_ms]));
  }
  private approval(row: Row): string {
    return this.digest(['owner-approved', row.id, row.owner, row.request_key, row.request_hash, row.due_ms]);
  }

  private seal(row: Row, request: ScheduledAnnouncement): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey, iv);
    cipher.setAAD(this.aad(row));
    const body = Buffer.concat([cipher.update(JSON.stringify(request), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  private unseal(row: Row): ScheduledAnnouncement {
    if (!row.sealed) throw new Error('Missing scheduled announcement');
    const raw = Buffer.from(row.sealed, 'base64');
    if (raw.length < 29) throw new Error('Invalid scheduled announcement');
    const cipher = createDecipheriv('aes-256-gcm', this.sealingKey, raw.subarray(0, 12));
    cipher.setAAD(this.aad(row));
    cipher.setAuthTag(raw.subarray(12, 28));
    const value = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8')) as ScheduledAnnouncement;
    if (this.owner(value.context.principal) !== row.owner || this.key(value.context) !== row.request_key
      || this.digest(['request', value.text, value.destination, value.dueAt]) !== row.request_hash
      || Date.parse(value.dueAt) !== row.due_ms) throw new Error('Scheduled announcement binding mismatch');
    return value;
  }

  create(request: ScheduledAnnouncement, approved: boolean, now: Date = new Date()): { id: string; state: State } | { state: 'key_conflict' } {
    if (!request.context.operationKey) throw new Error('Operation key required');
    const requestKey = this.key(request.context);
    const requestHash = this.digest(['request', request.text, request.destination, request.dueAt]);
    const existing = this.db.prepare('SELECT * FROM scheduled_announcements WHERE request_key = ?').get(requestKey) as unknown as Row | undefined;
    if (existing) return existing.request_hash === requestHash ? { id: existing.id, state: visibleState(existing.state) } : { state: 'key_conflict' };
    const count = this.db.prepare("SELECT COUNT(*) AS count FROM scheduled_announcements WHERE state IN ('pending', 'scheduled', 'preparing', 'dispatching')").get() as { count: number };
    if (count.count >= 100) throw new Error('Scheduled announcement queue full');
    const row: Row = {
      id: randomUUID(), owner: this.owner(request.context.principal), request_key: requestKey,
      request_hash: requestHash, due_ms: Date.parse(request.dueAt), state: approved ? 'scheduled' : 'pending', sealed: null, approval: null,
    };
    row.sealed = this.seal(row, request);
    this.transaction(() => {
      this.db.prepare('INSERT INTO scheduled_announcements VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, row.owner, row.request_key, row.request_hash, row.due_ms, row.state, row.sealed, null);
      this.db.prepare('INSERT INTO scheduled_announcement_history VALUES (?, ?, ?, ?, ?)')
        .run(row.id, row.owner, row.sealed, now.getTime(), Math.max(now.getTime(), row.due_ms) + HISTORY_RETENTION_MS);
    });
    return { id: row.id, state: row.state };
  }

  retry(context: OperationContext, text: string, destination: string, dueAt: string): { id: string; state: State } | { state: 'key_conflict' } | undefined {
    const row = this.db.prepare('SELECT id, state, request_hash FROM scheduled_announcements WHERE request_key = ?')
      .get(this.key(context)) as { id: string; state: State; request_hash: string } | undefined;
    if (!row) return undefined;
    return row.request_hash === this.digest(['request', text, destination, dueAt])
      ? { id: row.id, state: visibleState(row.state) } : { state: 'key_conflict' };
  }

  pending(owner: string): Array<{ id: string; state: State; text: string; destination: string; dueAt: string; targets: string[]; clientId: string }> {
    const rows = this.db.prepare("SELECT * FROM scheduled_announcements WHERE owner = ? AND state IN ('pending', 'scheduled', 'preparing') ORDER BY due_ms")
      .all(this.owner(owner)) as unknown as Row[];
    return rows.map((row) => {
      const request = this.unseal(row);
      return { id: row.id, state: visibleState(row.state), text: request.text, destination: request.destination, dueAt: request.dueAt,
        targets: this.displayNames(request), clientId: request.context.client };
    });
  }

  private displayNames(request: ScheduledAnnouncement): string[] {
    return request.targetNames.map((name, index) => {
      const id = request.targets[index];
      if (!id || name === id) return 'Unavailable speaker';
      const suffix = ` (${id})`;
      return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
    });
  }

  history(owner: string, now: Date) {
    this.cleanupHistory(now);
    const rows = this.db.prepare(`SELECT a.*, h.sealed AS history_sealed, h.updated_at
      FROM scheduled_announcements a JOIN scheduled_announcement_history h ON h.id = a.id AND h.owner = a.owner
      WHERE a.owner = ? AND a.state NOT IN ('pending', 'scheduled', 'preparing', 'dispatching')
      ORDER BY h.updated_at DESC, a.id LIMIT 100`).all(this.owner(owner)) as unknown as Array<Row & { history_sealed: string; updated_at: number }>;
    return rows.map((row) => {
      const request = this.unseal({ ...row, sealed: row.history_sealed });
      return { id: row.id, state: row.state, at: new Date(row.updated_at).toISOString(), text: request.text,
        clientId: request.context.client, destination: request.destination, dueAt: request.dueAt, targets: this.displayNames(request),
        authorization: request.grantId ? 'standing_permission' : row.approval === this.approval(row) ? 'owner_approval' : 'not_approved',
        playback: 'unconfirmed' };
    });
  }

  decide(owner: string, id: string, approve: boolean, now: Date): boolean {
    const row = this.db.prepare("SELECT * FROM scheduled_announcements WHERE id = ? AND owner = ? AND state = 'pending' AND due_ms > ?")
      .get(id, this.owner(owner), now.getTime()) as unknown as Row | undefined;
    if (!row) return false;
    this.unseal(row);
    return this.transaction(() => {
      const result = this.db.prepare("UPDATE scheduled_announcements SET state = ?, sealed = CASE WHEN ? THEN sealed ELSE NULL END, approval = ? WHERE id = ? AND state = 'pending'")
        .run(approve ? 'scheduled' : 'declined', approve ? 1 : 0, approve ? this.approval(row) : null, id);
      if (result.changes === 1 && !approve) this.markHistory(id, now);
      return result.changes === 1;
    });
  }

  cancel(owner: string, id: string, now: Date = new Date()): boolean {
    return this.transaction(() => {
      const result = this.db.prepare("UPDATE scheduled_announcements SET state = 'cancelled', sealed = NULL WHERE id = ? AND owner = ? AND state IN ('pending', 'scheduled', 'preparing')")
        .run(id, this.owner(owner));
      if (result.changes === 1) this.markHistory(id, now);
      return result.changes === 1;
    });
  }

  status(context: OperationContext): { id: string; state: State; playback: 'unconfirmed' } | undefined {
    const row = this.db.prepare('SELECT id, state FROM scheduled_announcements WHERE request_key = ?').get(this.key(context)) as { id: string; state: State } | undefined;
    return row ? { ...row, state: visibleState(row.state), playback: 'unconfirmed' } : undefined;
  }

  recover(now: Date): void {
    this.transaction(() => {
      this.db.prepare(`UPDATE scheduled_announcement_history SET updated_at = ?, retain_until = ? WHERE id IN
        (SELECT id FROM scheduled_announcements WHERE state IN ('preparing', 'dispatching') OR (state IN ('pending', 'scheduled') AND due_ms < ?))`)
        .run(now.getTime(), now.getTime() + HISTORY_RETENTION_MS, now.getTime());
      this.db.prepare("UPDATE scheduled_announcements SET state = 'unknown', sealed = NULL WHERE state = 'dispatching'").run();
      this.db.prepare("UPDATE scheduled_announcements SET state = 'missed', sealed = NULL WHERE state = 'preparing'").run();
      this.db.prepare("UPDATE scheduled_announcements SET state = 'missed', sealed = NULL WHERE state IN ('pending', 'scheduled') AND due_ms < ?").run(now.getTime());
      this.cleanupHistory(now);
    });
  }

  due(now: Date, maxDelayMs: number): Array<{ id: string; request: ScheduledAnnouncement }> {
    this.transaction(() => {
      this.db.prepare(`UPDATE scheduled_announcement_history SET updated_at = ?, retain_until = ? WHERE id IN
        (SELECT id FROM scheduled_announcements WHERE (state IN ('pending', 'scheduled', 'preparing') AND due_ms < ?) OR (state = 'pending' AND due_ms <= ?))`)
        .run(now.getTime(), now.getTime() + HISTORY_RETENTION_MS, now.getTime() - maxDelayMs, now.getTime());
      this.db.prepare("UPDATE scheduled_announcements SET state = 'missed', sealed = NULL WHERE state IN ('pending', 'scheduled', 'preparing') AND due_ms < ?")
        .run(now.getTime() - maxDelayMs);
      this.db.prepare("UPDATE scheduled_announcements SET state = 'authorization_missing', sealed = NULL WHERE state = 'pending' AND due_ms <= ?")
        .run(now.getTime());
    });
    const rows = this.db.prepare("SELECT * FROM scheduled_announcements WHERE state = 'scheduled' AND due_ms <= ? ORDER BY due_ms, id")
      .all(now.getTime()) as unknown as Row[];
    const result: Array<{ id: string; request: ScheduledAnnouncement }> = [];
    for (const row of rows) {
      let claimed = false;
      try {
        claimed = this.db.prepare("UPDATE scheduled_announcements SET state = 'preparing' WHERE id = ? AND state = 'scheduled'")
          .run(row.id).changes === 1;
        if (claimed) result.push({ id: row.id, request: this.unseal(row) });
      }
      catch {
        if (claimed) {
          try { this.finish(row.id, 'not_dispatched', false, now); } catch { /* leave the invalid payload sealed and undispatched */ }
        }
      }
    }
    return result;
  }

  beginDispatch(id: string): boolean {
    return this.db.prepare("UPDATE scheduled_announcements SET state = 'dispatching' WHERE id = ? AND state = 'preparing'")
      .run(id).changes === 1;
  }

  finish(id: string, status: 'accepted' | 'unknown' | 'failed' | 'not_dispatched' | 'authorization_missing' | 'target_changed' | 'missed',
    begun: boolean, now: Date = new Date()): void {
    this.transaction(() => {
      const result = this.db.prepare('UPDATE scheduled_announcements SET state = ?, sealed = NULL WHERE id = ? AND state = ?')
        .run(status, id, begun ? 'dispatching' : 'preparing');
      if (result.changes === 1) this.markHistory(id, now);
    });
  }

  preparing(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM scheduled_announcements WHERE id = ? AND state = 'preparing'").get(id) !== undefined;
  }

  hasOwnerApproval(id: string): boolean {
    const row = this.db.prepare("SELECT * FROM scheduled_announcements WHERE id = ? AND state = 'preparing'")
      .get(id) as unknown as Row | undefined;
    return row !== undefined && row.approval === this.approval(row);
  }
}

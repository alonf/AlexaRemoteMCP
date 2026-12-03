import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { APPROVAL_TTL_MS } from './approval.js';
import type { OperationContext } from './sqlite-journal.js';

type State = 'pending' | 'approved' | 'declined' | 'consumed' | 'expired';
const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60_000;
interface Row {
  id: string;
  owner: string;
  request_key: string;
  request_hash: string;
  precondition: string;
  sealed: string | null;
  state: State;
  expires_at: number;
}

export type ReviewResult = State | 'key_conflict' | 'conflict';

export class OwnerReviewStore {
  private readonly sealingKey: Buffer;
  private readonly bindingKey: Buffer;

  constructor(private readonly db: DatabaseSync, key: Buffer) {
    this.sealingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp personal review encryption', 32));
    this.bindingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp personal review binding', 32));
    db.exec(`CREATE TABLE IF NOT EXISTS personal_reviews (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL, precondition TEXT NOT NULL, sealed TEXT,
      state TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS personal_review_history (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, precondition TEXT NOT NULL, sealed TEXT NOT NULL,
      state TEXT NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retain_until INTEGER NOT NULL
    )`);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('SAVEPOINT personal_review_change');
    try {
      const result = work();
      this.db.exec('RELEASE personal_review_change');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO personal_review_change; RELEASE personal_review_change');
      throw error;
    }
  }

  private digest(value: unknown): string {
    return createHmac('sha256', this.bindingKey).update(JSON.stringify(value)).digest('hex');
  }

  private owner(principal: string): string {
    return this.digest(['owner', principal]);
  }

  private requestKey(context: OperationContext): string {
    return this.digest(['request', context.principal, context.client, context.operationKey]);
  }

  private aad(row: Pick<Row, 'id' | 'owner' | 'request_key' | 'request_hash' | 'precondition' | 'expires_at'>): Buffer {
    return Buffer.from(JSON.stringify([row.id, row.owner, row.request_key, row.request_hash, row.precondition, row.expires_at]));
  }

  private seal(row: Pick<Row, 'id' | 'owner' | 'request_key' | 'request_hash' | 'precondition' | 'expires_at'>, summary: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey, iv);
    cipher.setAAD(this.aad(row));
    const body = Buffer.concat([cipher.update(summary, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  private unseal(row: Row): string {
    if (!row.sealed) throw new Error('Missing review material');
    const raw = Buffer.from(row.sealed, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', this.sealingKey, raw.subarray(0, 12));
    cipher.setAAD(this.aad(row));
    cipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8');
  }

  cleanup(now: Date): void {
    this.transaction(() => {
      this.db.prepare(`UPDATE personal_review_history SET state = 'expired', updated_at = ? WHERE id IN
        (SELECT id FROM personal_reviews WHERE expires_at <= ? AND state IN ('pending', 'approved'))`)
        .run(now.getTime(), now.getTime());
      this.db.prepare("UPDATE personal_reviews SET state = 'expired', sealed = NULL WHERE expires_at <= ? AND state IN ('pending', 'approved')").run(now.getTime());
      this.db.prepare('DELETE FROM personal_reviews WHERE expires_at <= ?').run(now.getTime() - 24 * 60 * 60_000);
      this.db.prepare('DELETE FROM personal_review_history WHERE retain_until <= ?').run(now.getTime());
    });
  }

  request(context: OperationContext, requestHash: string, precondition: string, summary: string, now: Date, retainSummary = true): { result: ReviewResult; created: boolean } {
    this.cleanup(now);
    const key = this.requestKey(context);
    const row = this.db.prepare('SELECT * FROM personal_reviews WHERE request_key = ?').get(key) as unknown as Row | undefined;
    if (row) {
      if (row.request_hash !== requestHash) return { result: 'key_conflict', created: false };
      if (row.precondition !== precondition) return { result: 'conflict', created: false };
      return { result: row.state, created: false };
    }
    const count = this.db.prepare("SELECT COUNT(*) AS count FROM personal_reviews WHERE state = 'pending'").get() as { count: number };
    if (count.count >= 100) throw new Error('Review queue full');
    const rowData = { id: randomUUID(), owner: this.owner(context.principal), request_key: key, request_hash: requestHash,
      precondition, expires_at: now.getTime() + APPROVAL_TTL_MS };
    this.transaction(() => {
      const sealed = retainSummary ? this.seal(rowData, `v2:${JSON.stringify({ summary, clientId: context.client })}`) : null;
      this.db.prepare(`INSERT INTO personal_reviews
        (id, owner, request_key, request_hash, precondition, sealed, state, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`)
        .run(rowData.id, rowData.owner, key, requestHash, precondition, sealed, rowData.expires_at);
      if (sealed) this.db.prepare(`INSERT INTO personal_review_history
        (id, owner, request_key, request_hash, precondition, sealed, state, expires_at, updated_at, retain_until)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
        .run(rowData.id, rowData.owner, key, requestHash, precondition, sealed, rowData.expires_at,
          now.getTime(), now.getTime() + HISTORY_RETENTION_MS);
    });
    return { result: 'pending', created: true };
  }

  list(principal: string, now: Date): Array<{ id: string; summary: string; expiresAt: string; clientId?: string }> {
    this.cleanup(now);
    const rows = this.db.prepare("SELECT * FROM personal_reviews WHERE owner = ? AND state = 'pending' AND sealed IS NOT NULL ORDER BY expires_at")
      .all(this.owner(principal)) as unknown as Row[];
    return rows.map((row) => {
      const material = this.unseal(row);
      if (!material.startsWith('v2:')) return { id: row.id, summary: material, expiresAt: new Date(row.expires_at).toISOString() };
      const value: unknown = JSON.parse(material.slice(3));
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || typeof (value as Record<string, unknown>).summary !== 'string'
        || typeof (value as Record<string, unknown>).clientId !== 'string') throw new Error('Invalid review summary');
      const payload = value as { summary: string; clientId: string };
      return { id: row.id, summary: payload.summary, clientId: payload.clientId, expiresAt: new Date(row.expires_at).toISOString() };
    });
  }

  history(principal: string, now: Date): Array<{ id: string; state: State; summary: string; clientId: string; at: string }> {
    this.cleanup(now);
    const rows = this.db.prepare(`SELECT * FROM personal_review_history WHERE owner = ? AND state <> 'pending'
      ORDER BY updated_at DESC, id LIMIT 100`).all(this.owner(principal)) as unknown as Array<Row & { updated_at: number }>;
    return rows.map((row) => {
      const material = this.unseal(row);
      if (!material.startsWith('v2:')) throw new Error('Invalid review history');
      const payload: unknown = JSON.parse(material.slice(3));
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || typeof (payload as Record<string, unknown>).summary !== 'string'
        || typeof (payload as Record<string, unknown>).clientId !== 'string') throw new Error('Invalid review history');
      const value = payload as { summary: string; clientId: string };
      return { id: row.id, state: row.state, summary: value.summary, clientId: value.clientId,
        at: new Date(row.updated_at).toISOString() };
    });
  }

  status(context: OperationContext, now: Date): State | 'unavailable' {
    this.cleanup(now);
    const row = this.db.prepare('SELECT state FROM personal_reviews WHERE request_key = ?')
      .get(this.requestKey(context)) as { state: State } | undefined;
    return row?.state ?? 'unavailable';
  }

  inspect(context: OperationContext, requestHash: string, precondition: string, now: Date): ReviewResult | undefined {
    this.cleanup(now);
    const row = this.db.prepare('SELECT * FROM personal_reviews WHERE request_key = ?')
      .get(this.requestKey(context)) as unknown as Row | undefined;
    if (!row) return undefined;
    if (row.request_hash !== requestHash) return 'key_conflict';
    if (row.precondition !== precondition) return 'conflict';
    return row.state;
  }

  pendingCount(principal: string, now: Date): number {
    this.cleanup(now);
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM personal_reviews WHERE owner = ? AND state = 'pending'")
      .get(this.owner(principal)) as { count: number };
    return row.count;
  }

  decide(principal: string, id: string, approved: boolean, now: Date): boolean {
    this.cleanup(now);
    return this.transaction(() => {
      const state = approved ? 'approved' : 'declined';
      const result = this.db.prepare(`UPDATE personal_reviews SET state = ?, sealed = NULL
        WHERE id = ? AND owner = ? AND state = 'pending' AND expires_at > ?`)
        .run(state, id, this.owner(principal), now.getTime());
      if (Number(result.changes) !== 1) return false;
      this.db.prepare('UPDATE personal_review_history SET state = ?, updated_at = ? WHERE id = ? AND owner = ?')
        .run(state, now.getTime(), id, this.owner(principal));
      return true;
    });
  }

  consume(context: OperationContext, requestHash: string, precondition: string, now: Date): boolean {
    return this.transaction(() => {
      const key = this.requestKey(context);
      const result = this.db.prepare(`UPDATE personal_reviews SET state = 'consumed', sealed = NULL
        WHERE request_key = ? AND request_hash = ? AND precondition = ? AND state = 'approved' AND expires_at > ?`)
        .run(key, requestHash, precondition, now.getTime());
      if (Number(result.changes) !== 1) return false;
      this.db.prepare("UPDATE personal_review_history SET state = 'consumed', updated_at = ? WHERE request_key = ?").run(now.getTime(), key);
      return true;
    });
  }

  clientDecision(context: OperationContext, requestHash: string, precondition: string, decision: 'consumed' | 'declined', now: Date): boolean {
    return this.transaction(() => {
      const key = this.requestKey(context);
      const result = this.db.prepare(`UPDATE personal_reviews SET state = ?, sealed = NULL
        WHERE request_key = ? AND request_hash = ? AND precondition = ?
        AND state IN ('pending', 'approved') AND expires_at > ?`)
        .run(decision, key, requestHash, precondition, now.getTime());
      if (Number(result.changes) !== 1) return false;
      this.db.prepare('UPDATE personal_review_history SET state = ?, updated_at = ? WHERE request_key = ?').run(decision, now.getTime(), key);
      return true;
    });
  }
}

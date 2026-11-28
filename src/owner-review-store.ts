import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { APPROVAL_TTL_MS } from './approval.js';
import type { OperationContext } from './sqlite-journal.js';

type State = 'pending' | 'approved' | 'declined' | 'consumed' | 'expired';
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
    this.db.prepare("UPDATE personal_reviews SET state = 'expired', sealed = NULL WHERE expires_at <= ? AND state IN ('pending', 'approved')").run(now.getTime());
    this.db.prepare('DELETE FROM personal_reviews WHERE expires_at <= ?').run(now.getTime() - 24 * 60 * 60_000);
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
    this.db.prepare(`INSERT INTO personal_reviews
      (id, owner, request_key, request_hash, precondition, sealed, state, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .run(rowData.id, rowData.owner, key, requestHash, precondition, retainSummary ? this.seal(rowData, summary) : null, rowData.expires_at);
    return { result: 'pending', created: true };
  }

  list(principal: string, now: Date): Array<{ id: string; summary: string; expiresAt: string }> {
    this.cleanup(now);
    const rows = this.db.prepare("SELECT * FROM personal_reviews WHERE owner = ? AND state = 'pending' AND sealed IS NOT NULL ORDER BY expires_at")
      .all(this.owner(principal)) as unknown as Row[];
    return rows.map((row) => ({ id: row.id, summary: this.unseal(row), expiresAt: new Date(row.expires_at).toISOString() }));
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
    const result = this.db.prepare(`UPDATE personal_reviews SET state = ?, sealed = NULL
      WHERE id = ? AND owner = ? AND state = 'pending' AND expires_at > ?`)
      .run(approved ? 'approved' : 'declined', id, this.owner(principal), now.getTime());
    return Number(result.changes) === 1;
  }

  consume(context: OperationContext, requestHash: string, precondition: string, now: Date): boolean {
    const result = this.db.prepare(`UPDATE personal_reviews SET state = 'consumed', sealed = NULL
      WHERE request_key = ? AND request_hash = ? AND precondition = ? AND state = 'approved' AND expires_at > ?`)
      .run(this.requestKey(context), requestHash, precondition, now.getTime());
    return Number(result.changes) === 1;
  }

  clientDecision(context: OperationContext, requestHash: string, precondition: string, decision: 'consumed' | 'declined', now: Date): boolean {
    const result = this.db.prepare(`UPDATE personal_reviews SET state = ?, sealed = NULL
      WHERE request_key = ? AND request_hash = ? AND precondition = ?
      AND state IN ('pending', 'approved') AND expires_at > ?`)
      .run(decision, this.requestKey(context), requestHash, precondition, now.getTime());
    return Number(result.changes) === 1;
  }
}

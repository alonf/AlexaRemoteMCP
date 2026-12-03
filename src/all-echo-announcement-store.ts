import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { APPROVAL_TTL_MS } from './approval.js';
import type { OperationContext } from './sqlite-journal.js';

export interface AllEchoTarget { id: string; name: string; reason?: string }
export interface AllEchoResult { name: string; status: 'skipped' | 'failed' | 'uncertain'; reason?: string }
export interface AllEchoPayload {
  text?: string;
  clientName: string;
  clientId: string;
  included: AllEchoTarget[];
  excluded: AllEchoTarget[];
  batchStatus?: string;
  results?: AllEchoResult[];
}
type State = 'pending' | 'approved' | 'declined' | 'dispatching' | 'completed' | 'unknown' | 'expired';
interface Row {
  id: string;
  owner: string;
  request_key: string;
  text_hash: string;
  request_hash: string;
  sealed: string;
  approval: string | null;
  state: State;
  expires_at: number;
}

export class AllEchoAnnouncementStore {
  private readonly sealingKey: Buffer;
  private readonly bindingKey: Buffer;

  constructor(private readonly db: DatabaseSync, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid all-Echo key');
    this.sealingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp all-Echo encryption', 32));
    this.bindingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp all-Echo binding', 32));
    db.exec(`CREATE TABLE IF NOT EXISTS all_echo_announcements (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE,
      text_hash TEXT NOT NULL, request_hash TEXT NOT NULL, sealed TEXT NOT NULL,
      approval TEXT, state TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`);
  }

  private digest(value: unknown): string {
    return createHmac('sha256', this.bindingKey).update(JSON.stringify(value)).digest('hex');
  }

  private owner(principal: string): string { return this.digest(['owner', principal]); }
  private key(context: OperationContext): string { return this.digest(['request', context.principal, context.client, context.operationKey]); }
  private aad(row: Pick<Row, 'id' | 'owner' | 'request_key' | 'text_hash' | 'request_hash' | 'expires_at'>): Buffer {
    return Buffer.from(JSON.stringify([row.id, row.owner, row.request_key, row.text_hash, row.request_hash, row.expires_at]));
  }
  private approval(row: Row): string { return this.digest(['owner-approved', row.id, row.owner, row.request_key, row.request_hash, row.expires_at]); }
  private seal(row: Row, payload: AllEchoPayload): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey, iv);
    cipher.setAAD(this.aad(row));
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }
  private unseal(row: Row): AllEchoPayload {
    const raw = Buffer.from(row.sealed, 'base64');
    if (raw.length < 29) throw new Error('Invalid all-Echo request');
    const cipher = createDecipheriv('aes-256-gcm', this.sealingKey, raw.subarray(0, 12));
    cipher.setAAD(this.aad(row));
    cipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8')) as AllEchoPayload;
    if (!Array.isArray(payload.included) || !Array.isArray(payload.excluded)
      || (payload.text !== undefined && this.digest(['text', payload.text]) !== row.text_hash)
      || this.digest(['request', row.text_hash, payload.included, payload.excluded]) !== row.request_hash) {
      throw new Error('Invalid all-Echo binding');
    }
    return payload;
  }
  private row(context: OperationContext): Row | undefined {
    return this.db.prepare('SELECT * FROM all_echo_announcements WHERE request_key = ?').get(this.key(context)) as unknown as Row | undefined;
  }
  private expire(row: Row, now: Date): Row {
    if ((row.state === 'pending' || row.state === 'approved') && row.expires_at <= now.getTime()) {
      const payload = this.unseal(row);
      delete payload.text;
      const sealed = this.seal(row, payload);
      this.db.prepare("UPDATE all_echo_announcements SET state = 'expired', approval = NULL, sealed = ? WHERE id = ? AND state IN ('pending', 'approved')")
        .run(sealed, row.id);
      return { ...row, state: 'expired', approval: null, sealed };
    }
    return row;
  }

  recover(now: Date): void {
    const rows = this.db.prepare("SELECT * FROM all_echo_announcements WHERE state = 'dispatching' OR (state IN ('pending', 'approved') AND expires_at <= ?)")
      .all(now.getTime()) as unknown as Row[];
    for (const row of rows) {
      if (row.state !== 'dispatching') {
        this.expire(row, now);
        continue;
      }
      const payload = this.unseal(row);
      delete payload.text;
      this.db.prepare("UPDATE all_echo_announcements SET state = 'unknown', approval = NULL, sealed = ? WHERE id = ? AND state = 'dispatching'")
        .run(this.seal(row, payload), row.id);
    }
  }

  create(context: OperationContext, text: string, clientName: string, included: AllEchoTarget[], excluded: AllEchoTarget[], now: Date): void {
    const count = this.db.prepare("SELECT COUNT(*) AS count FROM all_echo_announcements WHERE state IN ('pending', 'approved') AND expires_at > ?")
      .get(now.getTime()) as { count: number };
    if (count.count >= 100) throw new Error('All-Echo approval queue full');
    const textHash = this.digest(['text', text]);
    const row: Row = {
      id: randomUUID(), owner: this.owner(context.principal), request_key: this.key(context), text_hash: textHash,
      request_hash: this.digest(['request', textHash, included, excluded]), sealed: '', approval: null,
      state: 'pending', expires_at: now.getTime() + APPROVAL_TTL_MS,
    };
    row.sealed = this.seal(row, { text, clientName, clientId: context.client, included, excluded });
    this.db.prepare('INSERT INTO all_echo_announcements VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.owner, row.request_key, row.text_hash, row.request_hash, row.sealed, null, row.state, row.expires_at);
  }

  get(context: OperationContext, text: string, now: Date): { state: State; payload: AllEchoPayload } | { state: 'key_conflict' } | undefined {
    let row = this.row(context);
    if (!row) return undefined;
    row = this.expire(row, now);
    if (row.text_hash !== this.digest(['text', text])) return { state: 'key_conflict' };
    const payload = this.unseal(row);
    if (row.state === 'approved' && row.approval !== this.approval(row)) throw new Error('Invalid owner approval');
    return { state: row.state, payload };
  }

  pending(principal: string, now: Date): Array<{ id: string; expiresAt: string; payload: AllEchoPayload }> {
    const rows = this.db.prepare("SELECT * FROM all_echo_announcements WHERE owner = ? AND state = 'pending' ORDER BY expires_at")
      .all(this.owner(principal)) as unknown as Row[];
    return rows.filter((row) => row.expires_at > now.getTime())
      .map((row) => ({ id: row.id, expiresAt: new Date(row.expires_at).toISOString(), payload: this.unseal(row) }));
  }
  history(principal: string): Array<{ id: string; state: State; expiresAt: string; payload: AllEchoPayload }> {
    const rows = this.db.prepare(`SELECT * FROM all_echo_announcements WHERE owner = ?
      AND state NOT IN ('pending', 'approved', 'dispatching') ORDER BY expires_at DESC, id LIMIT 100`)
      .all(this.owner(principal)) as unknown as Row[];
    return rows.map((row) => ({ id: row.id, state: row.state, expiresAt: new Date(row.expires_at).toISOString(), payload: this.unseal(row) }));
  }

  decide(principal: string, id: string, approved: boolean, now: Date): boolean {
    const row = this.db.prepare("SELECT * FROM all_echo_announcements WHERE id = ? AND owner = ? AND state = 'pending' AND expires_at > ?")
      .get(id, this.owner(principal), now.getTime()) as unknown as Row | undefined;
    if (!row) return false;
    const payload = this.unseal(row);
    if (!approved) delete payload.text;
    return Number(this.db.prepare("UPDATE all_echo_announcements SET state = ?, approval = ?, sealed = ? WHERE id = ? AND state = 'pending' AND expires_at > ?")
      .run(approved ? 'approved' : 'declined', approved ? this.approval(row) : null, this.seal(row, payload), id, now.getTime()).changes) === 1;
  }

  claim(context: OperationContext, text: string, now: Date): AllEchoPayload | undefined {
    const row = this.row(context);
    if (!row || row.state !== 'approved' || row.expires_at <= now.getTime()
      || row.text_hash !== this.digest(['text', text]) || row.approval !== this.approval(row)) return undefined;
    const payload = this.unseal(row);
    const result = this.db.prepare("UPDATE all_echo_announcements SET state = 'dispatching', approval = NULL WHERE id = ? AND state = 'approved' AND approval = ? AND expires_at > ?")
      .run(row.id, row.approval, now.getTime());
    return Number(result.changes) === 1 ? payload : undefined;
  }

  finish(context: OperationContext, batchStatus: string, results: AllEchoResult[]): boolean {
    const row = this.row(context);
    if (!row || row.state !== 'dispatching') return false;
    const payload = this.unseal(row);
    delete payload.text;
    payload.batchStatus = batchStatus;
    payload.results = results;
    return Number(this.db.prepare("UPDATE all_echo_announcements SET state = 'completed', sealed = ? WHERE id = ? AND state = 'dispatching'")
      .run(this.seal(row, payload), row.id).changes) === 1;
  }

  operationKey(context: OperationContext): string { return this.digest(['speech-operation', this.key(context)]); }
}

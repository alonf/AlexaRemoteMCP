import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { APPROVAL_TTL_MS } from './approval.js';
import type { CatalogChange } from './catalog-service.js';
import type { OperationContext } from './sqlite-journal.js';
import type { StandingGrantStore } from './standing-grant-store.js';
import type { SpeechPermission, SpeechPermissionMode } from './standing-grant-store.js';

type State = 'pending' | 'approved' | 'declined' | 'expired' | 'dispatching' | 'completed' | 'not_dispatched' | 'unknown';
const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60_000;
export interface SpeechPermissionChange {
  kind: 'speech-permission';
  client: string;
  target: string;
  action: SpeechPermission;
  mode: SpeechPermissionMode;
  revision: number;
}
export interface TargetGrantChange {
  kind: 'target-grant';
  client: string;
  policy: 'echo-notifications' | 'scheduled-announcements';
  target: string;
  allowed: boolean;
  revision: number;
}
export interface TaskOverrideChange {
  kind: 'task-override';
  client: string;
  target: string;
  task: 'create-reminder' | 'create-timer';
  override: 'inherit' | 'allow' | 'ask' | 'deny';
  revision: number;
}
export interface MasterDisabledChange {
  kind: 'master-disabled';
  target: string;
  masterDisabled: boolean;
  revision: number;
}
export interface PolicyGrantChange {
  kind: 'policy-grant';
  client: string;
  policy: 'echo-notifications' | 'list-items' | 'scheduled-announcements';
  mode: 'ask' | 'selected' | 'all';
  targets: string[];
  recurring: boolean;
  revision: number;
}
export interface AssistantLabelsChange {
  kind: 'assistant-labels';
  client: string;
  labels: string[];
  revision: number;
}
type ManagementChange = CatalogChange | SpeechPermissionChange | TargetGrantChange | TaskOverrideChange | MasterDisabledChange | PolicyGrantChange | AssistantLabelsChange;
interface Payload {
  clientId: string;
  clientName: string;
  change: ManagementChange;
  before: Array<{ id: string; entry: unknown }>;
  after: Array<{ id: string; entry: unknown }>;
}
interface Row {
  id: string;
  owner: string;
  request_key: string;
  request_hash: string;
  precondition: string;
  expires_at: number;
  sealed: string | null;
  approval: string | null;
  state: State;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  }
  return value;
}

export class ManagementApprovalStore {
  private readonly sealingKey: Buffer;
  private readonly bindingKey: Buffer;

  constructor(private readonly db: DatabaseSync, key: Buffer, private readonly grants: StandingGrantStore) {
    if (key.length !== 32) throw new Error('Invalid management approval key');
    this.sealingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp management review encryption', 32));
    this.bindingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp management review binding', 32));
    db.exec(`CREATE TABLE IF NOT EXISTS management_approvals (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL, precondition TEXT NOT NULL, expires_at INTEGER NOT NULL,
      sealed TEXT, approval TEXT, state TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS management_approval_history (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, sealed TEXT NOT NULL, updated_at INTEGER NOT NULL, retain_until INTEGER NOT NULL
    )`);
  }

  private digest(value: unknown): string {
    return createHmac('sha256', this.bindingKey).update(JSON.stringify(stable(value))).digest('hex');
  }
  private owner(principal: string): string { return this.digest(['owner', principal]); }
  private key(context: OperationContext): string { return this.digest(['request', context.principal, context.client, context.operationKey]); }
  requestHash(change: ManagementChange): string { return this.digest(['change', change]); }
  precondition(value: unknown): string { return this.digest(['catalog', value]); }
  private aad(row: Row): Buffer {
    return Buffer.from(JSON.stringify([row.id, row.owner, row.request_key, row.request_hash, row.precondition, row.expires_at]));
  }
  private approval(row: Row): string { return this.digest(['approved', row.id, row.owner, row.request_key, row.request_hash, row.precondition, row.expires_at]); }
  private seal(row: Row, payload: Payload): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey, iv);
    cipher.setAAD(this.aad(row));
    const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }
  private unseal(row: Row): Payload {
    if (!row.sealed) throw new Error('Missing management approval material');
    const raw = Buffer.from(row.sealed, 'base64');
    if (raw.length < 29) throw new Error('Invalid management approval material');
    const cipher = createDecipheriv('aes-256-gcm', this.sealingKey, raw.subarray(0, 12));
    cipher.setAAD(this.aad(row));
    cipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8')) as Payload;
    if (!payload || this.requestHash(payload.change) !== row.request_hash
      || !Array.isArray(payload.before) || !Array.isArray(payload.after)
      || typeof payload.clientId !== 'string' || typeof payload.clientName !== 'string') throw new Error('Invalid management approval binding');
    return payload;
  }
  private row(context: OperationContext): Row | undefined {
    return this.db.prepare('SELECT * FROM management_approvals WHERE request_key = ?').get(this.key(context)) as unknown as Row | undefined;
  }
  recover(now: Date): void {
    this.db.prepare(`UPDATE management_approval_history SET updated_at = ? WHERE id IN
      (SELECT id FROM management_approvals WHERE state = 'dispatching' OR (state IN ('pending', 'approved') AND expires_at <= ?))`)
      .run(now.getTime(), now.getTime());
    this.db.prepare("UPDATE management_approvals SET state = 'unknown', sealed = NULL, approval = NULL WHERE state = 'dispatching'").run();
    this.db.prepare("UPDATE management_approvals SET state = 'expired', sealed = NULL, approval = NULL WHERE state IN ('pending', 'approved') AND expires_at <= ?")
      .run(now.getTime());
    this.cleanupHistory(now);
  }
  cleanupHistory(now: Date): void {
    this.db.prepare('DELETE FROM management_approval_history WHERE retain_until <= ?').run(now.getTime());
  }
  get(context: OperationContext, change: ManagementChange, now: Date):
    | { state: State; precondition: string } | { state: 'key_conflict' } | undefined {
    const row = this.row(context);
    if (!row) return undefined;
    if (row.request_hash !== this.requestHash(change)) return { state: 'key_conflict' };
    if ((row.state === 'pending' || row.state === 'approved') && row.expires_at <= now.getTime()) {
      this.db.prepare("UPDATE management_approvals SET state = 'expired', sealed = NULL, approval = NULL WHERE id = ? AND state IN ('pending', 'approved')")
        .run(row.id);
      this.db.prepare('UPDATE management_approval_history SET updated_at = ? WHERE id = ?').run(now.getTime(), row.id);
      return { state: 'expired', precondition: row.precondition };
    }
    if (row.state === 'pending' || row.state === 'approved') this.unseal(row);
    if (row.state === 'approved' && row.approval !== this.approval(row)) throw new Error('Invalid owner approval');
    return { state: row.state, precondition: row.precondition };
  }
  create(context: OperationContext, payload: Payload, precondition: string, now: Date): void {
    this.grants.transaction(() => {
      const count = this.db.prepare("SELECT COUNT(*) AS count FROM management_approvals WHERE state IN ('pending', 'approved') AND expires_at > ?")
        .get(now.getTime()) as { count: number };
      if (count.count >= 100) throw new Error('Management approval queue full');
      const row: Row = { id: randomUUID(), owner: this.owner(context.principal), request_key: this.key(context),
        request_hash: this.requestHash(payload.change), precondition, expires_at: now.getTime() + APPROVAL_TTL_MS,
        sealed: null, approval: null, state: 'pending' };
      row.sealed = this.seal(row, payload);
      this.db.prepare('INSERT INTO management_approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, row.owner, row.request_key, row.request_hash, row.precondition, row.expires_at, row.sealed, null, row.state);
      this.cleanupHistory(now);
      this.db.prepare('INSERT INTO management_approval_history VALUES (?, ?, ?, ?, ?)')
        .run(row.id, row.owner, row.sealed, now.getTime(), now.getTime() + HISTORY_RETENTION_MS);
      this.grants.audit(context.principal, context.client, 'management-change', undefined, undefined, 'requested', now, row.id);
    });
  }
  pending(principal: string, now: Date) {
    const rows = this.db.prepare("SELECT * FROM management_approvals WHERE owner = ? AND state = 'pending' AND expires_at > ? ORDER BY expires_at")
      .all(this.owner(principal), now.getTime()) as unknown as Row[];
    return rows.map((row) => ({ id: row.id, expiresAt: new Date(row.expires_at).toISOString(), ...this.unseal(row) }));
  }
  history(principal: string, now: Date) {
    this.cleanupHistory(now);
    const rows = this.db.prepare(`SELECT a.*, h.sealed AS history_sealed, h.updated_at
      FROM management_approvals a JOIN management_approval_history h ON h.id = a.id AND h.owner = a.owner
      WHERE a.owner = ? AND a.state NOT IN ('pending', 'approved', 'dispatching')
      ORDER BY h.updated_at DESC, a.id LIMIT 100`).all(this.owner(principal)) as unknown as Array<Row & { history_sealed: string; updated_at: number }>;
    return rows.map((row) => ({ id: row.id, state: row.state, at: new Date(row.updated_at).toISOString(),
      ...this.unseal({ ...row, sealed: row.history_sealed }) }));
  }
  decide(principal: string, id: string, approved: boolean, now: Date): boolean {
    return this.grants.transaction(() => {
      const row = this.db.prepare("SELECT * FROM management_approvals WHERE id = ? AND owner = ? AND state = 'pending' AND expires_at > ?")
        .get(id, this.owner(principal), now.getTime()) as unknown as Row | undefined;
      if (!row) return false;
      const payload = this.unseal(row);
      const result = this.db.prepare("UPDATE management_approvals SET state = ?, approval = ?, sealed = ? WHERE id = ? AND state = 'pending'")
        .run(approved ? 'approved' : 'declined', approved ? this.approval(row) : null, approved ? row.sealed : null, row.id);
      if (Number(result.changes) !== 1) return false;
      this.db.prepare('UPDATE management_approval_history SET updated_at = ? WHERE id = ?').run(now.getTime(), row.id);
      this.grants.audit(principal, payload.clientId, 'management-change', undefined, undefined, approved ? 'approved' : 'declined', now, row.id);
      return true;
    });
  }
  claim(context: OperationContext, change: ManagementChange, precondition: string, now: Date): boolean {
    return this.grants.transaction(() => {
      const row = this.row(context);
      if (!row || row.state !== 'approved' || row.expires_at <= now.getTime() || row.request_hash !== this.requestHash(change)
        || row.precondition !== precondition || row.approval !== this.approval(row)) return false;
      this.unseal(row);
      const result = this.db.prepare("UPDATE management_approvals SET state = 'dispatching', approval = NULL WHERE id = ? AND state = 'approved' AND approval = ?")
        .run(row.id, row.approval);
      if (Number(result.changes) !== 1) return false;
      this.grants.audit(context.principal, context.client, 'management-change', undefined, undefined, 'dispatch_reserved', now, row.id);
      return true;
    });
  }
  dispatching(context: OperationContext, now: Date): boolean {
    const row = this.row(context);
    return row?.state === 'dispatching' && row.expires_at > now.getTime();
  }
  finish(context: OperationContext, state: 'completed' | 'not_dispatched' | 'unknown', now: Date): boolean {
    return this.grants.transaction(() => {
      const row = this.row(context);
      if (!row || row.state !== 'dispatching') return false;
      this.db.prepare('UPDATE management_approvals SET state = ?, sealed = NULL WHERE id = ? AND state = ?').run(state, row.id, 'dispatching');
      this.db.prepare('UPDATE management_approval_history SET updated_at = ? WHERE id = ?').run(now.getTime(), row.id);
      this.grants.audit(context.principal, context.client, 'management-change', undefined, undefined, state, now, row.id);
      return true;
    });
  }
}

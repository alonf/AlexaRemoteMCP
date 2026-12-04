import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashArguments, type JournalBegin, type JournalRecord } from './journal.js';
import type { Outcome } from './outcomes.js';
import type { OperationStore } from './ports.js';
import { VolumeRecoveryStore } from './volume-recovery-store.js';
import { SpeechThrottle } from './speech-throttle.js';
import { OwnerReviewStore } from './owner-review-store.js';
import { StandingGrantStore } from './standing-grant-store.js';
import { ScheduledAnnouncementStore } from './scheduled-announcement-store.js';
import { AllEchoAnnouncementStore } from './all-echo-announcement-store.js';
import { ManagementApprovalStore } from './management-approval-store.js';

interface Row {
  operation_id: string;
  operation: string;
  arguments_hash: string;
  targets: string;
  dispatched_at: string;
  outcome: string | null;
  principal: string | null;
  client: string | null;
  operation_key: string | null;
}

export interface OperationContext {
  principal: string;
  client: string;
  operationKey?: string;
}

export type OpenResult =
  | { kind: 'created'; record: JournalBegin }
  | { kind: 'replayed'; record: JournalRecord }
  | { kind: 'key_conflict' };

const COLUMNS = 'operation_id, operation, arguments_hash, targets, dispatched_at, outcome, principal, client, operation_key';

function toRecord(row: Row): JournalRecord {
  return {
    operationId: row.operation_id,
    operation: row.operation,
    argumentsHash: row.arguments_hash,
    targets: JSON.parse(row.targets) as string[],
    dispatchedAt: row.dispatched_at,
    ...(row.outcome ? { outcome: JSON.parse(row.outcome) as Outcome } : {}),
    ...(row.principal ? { principal: row.principal } : {}),
    ...(row.client ? { client: row.client } : {}),
    ...(row.operation_key ? { operationKey: row.operation_key } : {}),
  };
}

// Rollback-journal mode with full sync and a single writer process (see design D4).
export class SqliteJournal implements OperationStore {
  private readonly db: DatabaseSync;
  readonly volumeRecovery: VolumeRecoveryStore;
  readonly speechThrottle: SpeechThrottle;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS operations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL UNIQUE,
      operation TEXT NOT NULL,
      arguments_hash TEXT NOT NULL,
      targets TEXT NOT NULL,
      dispatched_at TEXT NOT NULL,
      outcome TEXT,
      ended_at TEXT,
      principal TEXT,
      client TEXT,
      operation_key TEXT
    )`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS operations_key
      ON operations(principal, operation_key) WHERE operation_key IS NOT NULL`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS approvals (
      nonce TEXT PRIMARY KEY,
      principal TEXT NOT NULL,
      client TEXT,
      operation TEXT NOT NULL,
      target_id TEXT NOT NULL,
      decision TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      decided_at TEXT,
      operation_id TEXT
    )`);
    this.volumeRecovery = new VolumeRecoveryStore(this.db);
    this.speechThrottle = new SpeechThrottle(this.db);
  }

  // The signed request state is never stored; only its nonce, so a state can be consumed once.
  requestApproval(nonce: string, context: OperationContext, operation: string, targetId: string, now: Date): void {
    this.db
      .prepare('INSERT INTO approvals(nonce, principal, client, operation, target_id, decision, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(nonce, context.principal, context.client, operation, targetId, 'requested', now.toISOString());
  }

  // True only for the first decision on a requested nonce, which makes approval single use.
  decideApproval(nonce: string, decision: 'granted' | 'declined' | 'expired' | 'invalid', now: Date): boolean {
    const result = this.db
      .prepare("UPDATE approvals SET decision = ?, decided_at = ? WHERE nonce = ? AND decision = 'requested'")
      .run(decision, now.toISOString(), nonce);
    return Number(result.changes) === 1;
  }

  noteApproval(context: OperationContext, operation: string, targetId: string, decision: 'invalid', now: Date): void {
    this.db
      .prepare('INSERT INTO approvals(nonce, principal, client, operation, target_id, decision, requested_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), context.principal, context.client, operation, targetId, decision, now.toISOString(), now.toISOString());
  }

  linkApproval(nonce: string, operationId: string): void {
    this.db.prepare('UPDATE approvals SET operation_id = ? WHERE nonce = ?').run(operationId, nonce);
  }

  // Still-undecided approvals inside their lifetime, for one principal. Returns timings and the operation kind only.
  pendingApprovals(principal: string, now: Date, ttlMs: number): Array<{ operation: string; requestedSecondsAgo: number; expiresInSeconds: number }> {
    const rows = this.db
      .prepare("SELECT operation, requested_at FROM approvals WHERE principal = ? AND decision = 'requested' ORDER BY requested_at")
      .all(principal) as Array<{ operation: string; requested_at: string }>;
    return rows.flatMap((row) => {
      const age = now.getTime() - Date.parse(row.requested_at);
      return age >= 0 && age < ttlMs
        ? [{ operation: row.operation, requestedSecondsAgo: Math.floor(age / 1000), expiresInSeconds: Math.ceil((ttlMs - age) / 1000) }]
        : [];
    });
  }

  approvalDecision(nonce: string): string | undefined {
    const row = this.db.prepare('SELECT decision FROM approvals WHERE nonce = ?').get(nonce) as { decision: string } | undefined;
    return row?.decision;
  }

  async begin(operation: string, args: unknown, targets: string[], now: Date = new Date()): Promise<JournalBegin> {
    const record = this.newRecord(operation, args, targets, now);
    this.insert(record);
    return record;
  }

  // Records a keyed mutation. A repeated key from the same principal returns the original
  // record instead of creating a second one, so the caller must not dispatch again.
  async open(context: OperationContext, operation: string, args: unknown, targets: string[], now: Date = new Date()): Promise<OpenResult> {
    const record = this.newRecord(operation, args, targets, now);
    if (context.operationKey) {
      const existing = this.db
        .prepare(`SELECT ${COLUMNS} FROM operations WHERE principal = ? AND operation_key = ?`)
        .get(context.principal, context.operationKey) as unknown as Row | undefined;
      if (existing) {
        return existing.client === context.client && existing.arguments_hash === record.argumentsHash
          ? { kind: 'replayed', record: toRecord(existing) }
          : { kind: 'key_conflict' };
      }
    }
    this.insert(record, context);
    return { kind: 'created', record };
  }

  // Returns the record only to the principal that created it.
  async get(principal: string, operationId: string): Promise<JournalRecord | undefined> {
    const row = this.db
      .prepare(`SELECT ${COLUMNS} FROM operations WHERE operation_id = ? AND principal = ?`)
      .get(operationId, principal) as unknown as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  async getByOperationKey(principal: string, operationKey: string): Promise<JournalRecord | undefined> {
    const row = this.db
      .prepare(`SELECT ${COLUMNS} FROM operations WHERE principal = ? AND operation_key = ?`)
      .get(principal, operationKey) as unknown as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  hasPersonalOperations(): boolean {
    return this.db.prepare("SELECT 1 FROM operations WHERE operation LIKE 'personal-%' LIMIT 1").get() !== undefined;
  }

  hasPersonalReviews(): boolean {
    return ['personal_reviews', 'personal_review_history'].some((name) => {
      const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
      return table !== undefined && this.db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get() !== undefined;
    });
  }

  ownerReviews(key: Buffer): OwnerReviewStore {
    return new OwnerReviewStore(this.db, key);
  }

  standingGrants(key: Buffer): StandingGrantStore {
    return new StandingGrantStore(this.db, key);
  }

  scheduledAnnouncements(key: Buffer): ScheduledAnnouncementStore {
    return new ScheduledAnnouncementStore(this.db, key);
  }

  allEchoAnnouncements(key: Buffer): AllEchoAnnouncementStore {
    return new AllEchoAnnouncementStore(this.db, key);
  }

  managementApprovals(key: Buffer, grants: StandingGrantStore): ManagementApprovalStore {
    return new ManagementApprovalStore(this.db, key, grants);
  }

  hasStandingGrants(): boolean {
    const tables = [
      'standing_grants',
      'standing_policy_grants',
      'standing_policy_master_disabled',
      'standing_master_disabled_versions',
      'standing_policy_task_overrides',
      'standing_task_override_versions',
      'standing_policy_audit',
      'standing_policy_versions',
      'standing_grant_connections',
      'standing_assistant_labels',
      'standing_management_view',
      'standing_management_metadata',
      'standing_management_permissions',
      'standing_speech_permissions',
      'scheduled_announcements',
      'scheduled_announcement_history',
      'all_echo_announcements',
      'management_approvals',
      'management_approval_history',
    ];
    return tables.some((name) => {
      const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
      return exists !== undefined && this.db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get() !== undefined;
    });
  }

  ensurePersonalKey(fingerprint: string): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS personal_metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const row = this.db.prepare("SELECT value FROM personal_metadata WHERE name = 'key'").get() as { value: string } | undefined;
    if (row?.value === fingerprint) return;
    if (this.hasPersonalOperations() || this.hasPersonalReviews() || this.hasStandingGrants()) throw new Error('Personal operation key does not match the journal');
    this.db.prepare("INSERT INTO personal_metadata(name, value) VALUES ('key', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
      .run(fingerprint);
  }

  // Marks every incomplete record unknown. Nothing is sent to Amazon for them.
  recoverOnStart(now: Date = new Date()): number {
    const result = this.db
      .prepare('UPDATE operations SET outcome = ?, ended_at = ? WHERE outcome IS NULL')
      .run(JSON.stringify({ status: 'unknown' }), now.toISOString());
    return Number(result.changes);
  }

  private newRecord(operation: string, args: unknown, targets: string[], now: Date): JournalBegin {
    return {
      operationId: randomUUID(),
      operation,
      argumentsHash: hashArguments(args),
      targets,
      dispatchedAt: now.toISOString(),
    };
  }

  private insert(record: JournalBegin, context?: OperationContext): void {
    this.db
      .prepare('INSERT INTO operations(operation_id, operation, arguments_hash, targets, dispatched_at, principal, client, operation_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        record.operationId, record.operation, record.argumentsHash, JSON.stringify(record.targets), record.dispatchedAt,
        context?.principal ?? null, context?.client ?? null, context?.operationKey ?? null,
      );
  }

  async end(operationId: string, outcome: Outcome, now: Date = new Date()): Promise<void> {
    this.db
      .prepare('UPDATE operations SET outcome = ?, ended_at = ? WHERE operation_id = ? AND outcome IS NULL')
      .run(JSON.stringify(outcome), now.toISOString(), operationId);
  }

  async read(): Promise<JournalRecord[]> {
    const rows = this.db.prepare('SELECT operation_id, operation, arguments_hash, targets, dispatched_at, outcome FROM operations ORDER BY seq').all() as unknown as Row[];
    return rows.map((row) => ({
      operationId: row.operation_id,
      operation: row.operation,
      argumentsHash: row.arguments_hash,
      targets: JSON.parse(row.targets) as string[],
      dispatchedAt: row.dispatched_at,
      ...(row.outcome ? { outcome: JSON.parse(row.outcome) as Outcome } : {}),
    }));
  }

  // A record without an outcome may or may not have been dispatched; report it unknown and never replay.
  async recover(): Promise<JournalRecord[]> {
    const records = await this.read();
    return records.map((r) => (r.outcome ? r : { ...r, outcome: { status: 'unknown' } }));
  }

  close(): void {
    this.db.close();
  }
}

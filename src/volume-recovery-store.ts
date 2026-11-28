import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const VOLUME_RECOVERY_PHASES = [
  'prepared', 'boost_dispatched', 'boost_write_accepted', 'boost_accepted', 'boost_failed', 'boost_unknown',
  'speech_dispatched', 'waiting', 'restore_dispatched', 'restore_write_accepted', 'restore_failed', 'restore_unknown',
  'restored', 'conflict', 'superseded', 'not_dispatched', 'owner_acknowledged',
] as const;
export type VolumeRecoveryPhase = (typeof VOLUME_RECOVERY_PHASES)[number];

export interface VolumeRecovery {
  id: string;
  operationId: string;
  targetDigest: string;
  original: number;
  boost: number;
  phase: VolumeRecoveryPhase;
  deadline: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

interface RecoveryRow extends Omit<VolumeRecovery, 'active'> {
  active: number;
}

export interface RecoverySpeech {
  operationId: string;
  durationMs: number;
  state: 'reserved' | 'inflight' | 'settled' | 'cancelled';
}

const COLUMNS = `recovery_id AS id, operation_id AS operationId, target_digest AS targetDigest,
  original, boost, phase, deadline, active, created_at AS createdAt, updated_at AS updatedAt`;
const TERMINAL = new Set<VolumeRecoveryPhase>(['restored', 'conflict', 'superseded', 'not_dispatched', 'owner_acknowledged']);
const asRecovery = (row: RecoveryRow): VolumeRecovery => ({ ...row, active: row.active === 1 });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_ACK_WAIT_MS = 5 * 60_000;
const OWNER_ACK_CONDITIONS = `recovery_id = ? AND target_digest = ? AND active = 1
  AND phase = 'boost_write_accepted' AND updated_at <= ?
  AND (deadline IS NULL OR deadline <= ?)
  AND EXISTS (SELECT 1 FROM volume_recovery_speech s
    WHERE s.recovery_id = volume_recovery.recovery_id AND s.operation_id = volume_recovery.operation_id)
  AND NOT EXISTS (SELECT 1 FROM volume_recovery_speech s
    LEFT JOIN operations o ON o.operation_id = s.operation_id
    WHERE s.recovery_id = volume_recovery.recovery_id
    AND (s.state = 'inflight' OR o.operation_id IS NULL OR o.ended_at IS NULL
      OR o.ended_at > ? OR o.operation NOT LIKE 'speech%'
      OR CASE WHEN json_valid(o.outcome) THEN json_extract(o.outcome, '$.status') ELSE NULL END IS NULL
      OR CASE WHEN json_valid(o.outcome) THEN json_extract(o.outcome, '$.status') ELSE NULL END NOT IN ('accepted', 'not_dispatched')))`;

export class VolumeRecoveryStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS volume_recovery (
      recovery_id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL,
      target_digest TEXT NOT NULL,
      original INTEGER NOT NULL,
      boost INTEGER NOT NULL,
      phase TEXT NOT NULL,
      deadline TEXT,
      active INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS volume_recovery_active_target ON volume_recovery(target_digest) WHERE active = 1');
    db.exec(`CREATE TABLE IF NOT EXISTS volume_recovery_speech (
      recovery_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      state TEXT NOT NULL,
      PRIMARY KEY (recovery_id, operation_id)
    )`);
  }

  create(input: { operationId: string; targetDigest: string; original: number; boost: number }, now = new Date()): VolumeRecovery | undefined {
    if (!uuid.test(input.operationId) || !/^[0-9a-f]{32}$/.test(input.targetDigest)
      || !Number.isInteger(input.original) || input.original < 0 || input.original > 100
      || !Number.isInteger(input.boost) || input.boost <= input.original || input.boost > 100) {
      throw new Error('Invalid volume recovery snapshot');
    }
    const id = randomUUID();
    const at = now.toISOString();
    const result = this.db.prepare(`INSERT INTO volume_recovery
      (recovery_id, operation_id, target_digest, original, boost, phase, deadline, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'prepared', NULL, 1, ?, ?) ON CONFLICT DO NOTHING`)
      .run(id, input.operationId, input.targetDigest, input.original, input.boost, at, at);
    return Number(result.changes) === 1 ? this.get(id) : undefined;
  }

  get(id: string): VolumeRecovery | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM volume_recovery WHERE recovery_id = ?`).get(id) as unknown as RecoveryRow | undefined;
    return row && asRecovery(row);
  }

  activeFor(targetDigest: string): VolumeRecovery | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM volume_recovery WHERE target_digest = ? AND active = 1`).get(targetDigest) as unknown as RecoveryRow | undefined;
    return row && asRecovery(row);
  }

  list(): VolumeRecovery[] {
    const rows = this.db.prepare(`SELECT ${COLUMNS} FROM volume_recovery ORDER BY created_at, recovery_id`).all() as unknown as RecoveryRow[];
    return rows.map(asRecovery);
  }

  expireCompleted(before: Date): number {
    const cutoff = before.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`DELETE FROM volume_recovery_speech WHERE recovery_id IN
        (SELECT recovery_id FROM volume_recovery WHERE active = 0 AND phase IN ('restored', 'superseded', 'not_dispatched') AND updated_at < ?)`).run(cutoff);
      const result = this.db.prepare(`DELETE FROM volume_recovery
        WHERE active = 0 AND phase IN ('restored', 'superseded', 'not_dispatched') AND updated_at < ?`).run(cutoff);
      this.db.exec('COMMIT');
      return Number(result.changes);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  transition(id: string, from: VolumeRecoveryPhase, to: VolumeRecoveryPhase, now = new Date()): boolean {
    if (!VOLUME_RECOVERY_PHASES.includes(from) || !VOLUME_RECOVERY_PHASES.includes(to)) throw new Error('Invalid volume recovery phase');
    const result = this.db.prepare(`UPDATE volume_recovery SET phase = ?, active = ?, updated_at = ?
      WHERE recovery_id = ? AND active = 1 AND phase = ?`)
      .run(to, TERMINAL.has(to) ? 0 : 1, now.toISOString(), id, from);
    return Number(result.changes) === 1;
  }

  markObservedConflict(id: string, targetDigest: string, boost: number, now = new Date()): boolean {
    const at = now.toISOString();
    const result = this.db.prepare(`UPDATE volume_recovery SET phase = 'conflict', active = 0, updated_at = ?
      WHERE recovery_id = ? AND target_digest = ? AND boost = ? AND active = 1 AND phase = 'boost_accepted'
      AND deadline IS NOT NULL AND deadline <= ?
      AND NOT EXISTS (SELECT 1 FROM volume_recovery_speech
        WHERE recovery_id = ? AND state IN ('reserved', 'inflight'))`)
      .run(at, id, targetDigest, boost, at, id);
    return Number(result.changes) === 1;
  }

  canOwnerAcknowledge(id: string, targetDigest: string, now = new Date()): boolean {
    if (!uuid.test(id) || !/^[0-9a-f]{32}$/.test(targetDigest)) return false;
    const cutoff = new Date(now.getTime() - OWNER_ACK_WAIT_MS).toISOString();
    const row = this.db.prepare(`SELECT 1 AS eligible FROM volume_recovery WHERE ${OWNER_ACK_CONDITIONS}`)
      .get(id, targetDigest, cutoff, now.toISOString(), cutoff) as { eligible: number } | undefined;
    return row?.eligible === 1;
  }

  ownerAcknowledge(id: string, targetDigest: string, now = new Date()): boolean {
    if (!uuid.test(id) || !/^[0-9a-f]{32}$/.test(targetDigest)) return false;
    const cutoff = new Date(now.getTime() - OWNER_ACK_WAIT_MS).toISOString();
    const result = this.db.prepare(`UPDATE volume_recovery SET phase = 'owner_acknowledged', active = 0, updated_at = ?
      WHERE ${OWNER_ACK_CONDITIONS}`).run(now.toISOString(), id, targetDigest, cutoff, now.toISOString(), cutoff);
    return Number(result.changes) === 1;
  }

  extendDeadline(id: string, deadline: Date, now = new Date()): boolean {
    const until = deadline.toISOString();
    const result = this.db.prepare(`UPDATE volume_recovery SET
      deadline = CASE WHEN deadline IS NULL OR deadline < ? THEN ? ELSE deadline END, updated_at = ?
      WHERE recovery_id = ? AND active = 1`)
      .run(until, until, now.toISOString(), id);
    return Number(result.changes) === 1;
  }

  reserveSpeech(id: string, operationId: string, durationMs: number): boolean {
    if (!uuid.test(id) || !uuid.test(operationId) || !Number.isInteger(durationMs) || durationMs <= 0 || durationMs > 300_000) {
      throw new Error('Invalid volume recovery speech');
    }
    const result = this.db.prepare(`INSERT INTO volume_recovery_speech (recovery_id, operation_id, duration_ms, state)
      SELECT recovery_id, ?, ?, 'reserved' FROM volume_recovery WHERE recovery_id = ? AND active = 1
      ON CONFLICT DO NOTHING`).run(operationId, durationMs, id);
    return Number(result.changes) === 1;
  }

  beginSpeech(id: string, operationId: string, now = new Date()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const active = this.get(id);
      if (!active?.active) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const row = this.db.prepare(`SELECT duration_ms AS durationMs FROM volume_recovery_speech
        WHERE recovery_id = ? AND operation_id = ? AND state = 'reserved'`).get(id, operationId) as { durationMs: number } | undefined;
      if (!row) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare("UPDATE volume_recovery_speech SET state = 'inflight' WHERE recovery_id = ? AND operation_id = ? AND state = 'reserved'")
        .run(id, operationId);
      this.extendDeadline(id, new Date(now.getTime() + row.durationMs), now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  cancelSpeech(id: string, operationId: string): boolean {
    const result = this.db.prepare(`UPDATE volume_recovery_speech SET state = 'cancelled'
      WHERE recovery_id = ? AND operation_id = ? AND state = 'reserved'`).run(id, operationId);
    return Number(result.changes) === 1;
  }

  cancelUnsentSpeech(id: string, operationId: string, now: Date, settleMs: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`UPDATE volume_recovery_speech SET state = 'cancelled'
        WHERE recovery_id = ? AND operation_id = ? AND state IN ('reserved', 'inflight')`).run(id, operationId);
      if (Number(result.changes) === 1) this.extendDeadline(id, new Date(now.getTime() + settleMs), now);
      this.db.exec('COMMIT');
      return Number(result.changes) === 1;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  settleSpeech(id: string, operationId: string, now = new Date()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`SELECT duration_ms AS durationMs FROM volume_recovery_speech
        WHERE recovery_id = ? AND operation_id = ? AND state = 'inflight'`).get(id, operationId) as { durationMs: number } | undefined;
      if (!row) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare("UPDATE volume_recovery_speech SET state = 'settled' WHERE recovery_id = ? AND operation_id = ? AND state = 'inflight'")
        .run(id, operationId);
      this.extendDeadline(id, new Date(now.getTime() + row.durationMs), now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  speeches(id: string): RecoverySpeech[] {
    return this.db.prepare(`SELECT operation_id AS operationId, duration_ms AS durationMs, state
      FROM volume_recovery_speech WHERE recovery_id = ?`).all(id) as unknown as RecoverySpeech[];
  }
}

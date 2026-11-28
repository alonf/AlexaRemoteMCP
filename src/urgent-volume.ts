import { createHash } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { normalizeWrite } from './outcomes.js';
import type { AlexaPort } from './ports.js';
import type { VolumeRecovery, VolumeRecoveryStore } from './volume-recovery-store.js';
import type { WriteResponse } from './write-outcome.js';

const READ_TIMEOUT_MS = 3000;
const WRITE_TIMEOUT_MS = 3000;
const SETTLE_MS = 2000;
const RETRY_MS = 30_000;
const MAX_READ_RETRIES = 5;
const COMPLETED_RETENTION_MS = 30 * 24 * 60 * 60_000;

export const volumeTargetDigest = (serial: string): string =>
  createHash('sha256').update(serial).digest('hex').slice(0, 32);

export const urgentSpeechDelay = (text: string): number =>
  (10 + Math.ceil(text.length / 8)) * 1000;

export function volumeRecoveryStatus(store: VolumeRecoveryStore, now = new Date()) {
  return store.list().map((record) => {
    const boost = record.phase === 'prepared' || record.phase === 'not_dispatched' ? 'not_dispatched'
      : record.phase === 'boost_failed' ? 'failed'
        : record.phase === 'boost_dispatched' || record.phase === 'boost_unknown' ? 'unknown'
          : record.phase === 'boost_write_accepted' || record.phase === 'owner_acknowledged' ? 'accepted' : 'observed';
    const restore = record.phase === 'not_dispatched' ? 'not_needed'
      : record.phase === 'restore_failed' ? 'failed'
        : record.phase === 'restore_dispatched' || record.phase === 'restore_unknown' ? 'unknown'
          : record.phase === 'restore_write_accepted' ? 'accepted'
            : record.phase === 'restored' ? 'observed'
              : record.phase === 'conflict' ? 'conflict'
                : record.phase === 'superseded' ? 'superseded'
                  : record.phase === 'owner_acknowledged' ? 'owner_acknowledged' : 'pending';
    const speechUnresolved = store.speeches(record.id).some((speech) => speech.state === 'reserved' || speech.state === 'inflight');
    const overdue = record.active && record.deadline !== null && Date.parse(record.deadline) <= now.getTime();
    return {
      id: record.id,
      targetRef: record.targetDigest,
      original: record.original,
      target: record.boost,
      boost,
      restore,
      speechUnresolved,
      deadline: record.deadline,
      overdue,
      updatedAt: record.updatedAt,
      canAcknowledge: store.canOwnerAcknowledge(record.id, record.targetDigest, now),
    };
  });
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function writeStatus(response: WriteResponse | undefined): 'accepted' | 'failed' | 'unknown' | 'not_dispatched' {
  if (!response) return 'unknown';
  return normalizeWrite(response, (body) => {
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const data = body as Record<string, unknown>;
      if (data.success === false || (Array.isArray(data.errors) && data.errors.length)) return { status: 'failed' };
    }
    return { status: 'accepted' };
  }).status as 'accepted' | 'failed' | 'unknown' | 'not_dispatched';
}

export interface UrgentVolumePolicy {
  canRestore(serial: string, original: number, boost: number): boolean;
}

export class RecoveryUnavailable extends Error {}

// Coordinates only one process; SQLite retains the state needed after that process stops.
export class UrgentVolume {
  private readonly locks = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retries = new Map<string, number>();
  private retentionTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(
    private readonly adapter: AlexaPort,
    private readonly store: VolumeRecoveryStore,
    private readonly policy: UrgentVolumePolicy,
    private readonly now: () => Date = () => new Date(),
    private readonly sleep: (ms: number) => Promise<void> = delay,
  ) {}

  private async locked<T>(serial: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(serial) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => held);
    this.locks.set(serial, tail);
    await previous;
    try { return await action(); } finally {
      release();
      if (this.locks.get(serial) === tail) this.locks.delete(serial);
    }
  }

  async prepare(
    serial: string,
    target: number | undefined,
    operationId: string,
    durationMs: number,
    canBoost: () => boolean = () => true,
  ): Promise<string | undefined> {
    return this.locked(serial, async () => {
      if (this.stopped) throw new RecoveryUnavailable();
      const digest = volumeTargetDigest(serial);
      let existing: VolumeRecovery | undefined;
      try {
        existing = this.store.activeFor(digest);
      } catch {
        throw new RecoveryUnavailable();
      }
      if (existing) {
        try {
          if (this.store.reserveSpeech(existing.id, operationId, durationMs)) return existing.id;
        } catch { /* Refuse speech if the existing recovery cannot be reserved. */ }
        throw new RecoveryUnavailable();
      }
      if (target === undefined) return undefined;
      let reservedId: string | undefined;
      try {
        const read = await bounded(this.adapter.mediaVolume(serial), READ_TIMEOUT_MS);
        if (this.stopped) throw new RecoveryUnavailable();
        if (read?.status !== 'available' || read.level >= target || !canBoost()) return undefined;
        const record = this.store.create({ operationId, targetDigest: digest, original: read.level, boost: target }, this.now());
        if (!record) throw new RecoveryUnavailable();
        if (!this.store.reserveSpeech(record.id, operationId, durationMs)) {
          this.store.transition(record.id, 'prepared', 'not_dispatched', this.now());
          return undefined;
        }
        reservedId = record.id;
        if (!this.store.transition(record.id, 'prepared', 'boost_dispatched', this.now())) return reservedId;
        const response = await bounded(this.adapter.setVolume(serial, target), WRITE_TIMEOUT_MS);
        if (this.stopped) throw new RecoveryUnavailable();
        const status = writeStatus(response);
        if (status === 'not_dispatched') {
          this.store.cancelSpeech(record.id, operationId);
          this.store.transition(record.id, 'boost_dispatched', 'not_dispatched', this.now());
          return undefined;
        }
        if (status !== 'accepted') {
          this.store.transition(record.id, 'boost_dispatched', status === 'failed' ? 'boost_failed' : 'boost_unknown', this.now());
          return reservedId;
        }
        if (!this.store.transition(record.id, 'boost_dispatched', 'boost_write_accepted', this.now())) return reservedId;
        await this.sleep(SETTLE_MS);
        if (this.stopped) throw new RecoveryUnavailable();
        const observed = await bounded(this.adapter.mediaVolume(serial), READ_TIMEOUT_MS);
        if (this.stopped) throw new RecoveryUnavailable();
        if (observed?.status !== 'available' || observed.level !== target) {
          return reservedId;
        }
        this.store.transition(record.id, 'boost_write_accepted', 'boost_accepted', this.now());
        return reservedId;
      } catch (error) {
        if (error instanceof RecoveryUnavailable) throw error;
        return reservedId;
      }
    });
  }

  cancelUnsentSpeech(ids: readonly string[], operationId: string): void {
    for (const id of ids) {
      try {
        if (this.store.cancelUnsentSpeech(id, operationId, this.now(), SETTLE_MS)) this.schedule(id);
      } catch { /* Leave the reservation unresolved if cleanup cannot be persisted. */ }
    }
  }

  beginSpeech(ids: readonly string[], operationId: string): string[] {
    const begun: string[] = [];
    for (const id of ids) {
      try {
        if (this.store.beginSpeech(id, operationId, this.now())) begun.push(id);
      } catch {
        // A missing dispatch marker leaves the recovery unresolved rather than risking an early restore.
      }
    }
    return begun;
  }

  finishSpeech(ids: readonly string[], operationId: string, certain: boolean): void {
    if (!certain || this.stopped) return;
    for (const id of ids) {
      try {
        if (this.store.settleSpeech(id, operationId, this.now())) this.schedule(id);
      } catch { /* Leave uncertain work durable. */ }
    }
  }

  async explicitVolume<T>(serial: string, action: () => Promise<T>): Promise<T | undefined> {
    return this.locked(serial, async () => {
      if (this.stopped) return undefined;
      try {
        const existing = this.store.activeFor(volumeTargetDigest(serial));
        if (existing) {
          if (existing.phase !== 'boost_accepted') return undefined;
          if (!this.store.transition(existing.id, existing.phase, 'superseded', this.now())) return undefined;
          this.unschedule(existing.id);
        }
      } catch {
        return undefined;
      }
      return action();
    });
  }

  start(): void {
    const expire = () => {
      try { this.store.expireCompleted(new Date(this.now().getTime() - COMPLETED_RETENTION_MS)); }
      catch { /* Retain records if expiration cannot be persisted. */ }
    };
    expire();
    if (!this.retentionTimer) {
      this.retentionTimer = setInterval(expire, 24 * 60 * 60_000);
      this.retentionTimer.unref();
    }
    for (const record of this.store.list().filter((item) => item.active)) {
      try {
        if (record.phase === 'prepared') {
          this.store.transition(record.id, 'prepared', 'not_dispatched', this.now());
        } else if (record.phase === 'boost_dispatched') {
          this.store.transition(record.id, 'boost_dispatched', 'boost_unknown', this.now());
        } else if (record.phase === 'restore_dispatched') {
          this.store.transition(record.id, 'restore_dispatched', 'restore_unknown', this.now());
        } else if (record.phase === 'boost_accepted') {
          // A failed dispatch-marker write can leave a reserved entry even if speech was sent.
          if (this.store.speeches(record.id).some((speech) => speech.state === 'reserved' || speech.state === 'inflight')) continue;
          if (!record.deadline) this.store.extendDeadline(record.id, new Date(this.now().getTime() + SETTLE_MS), this.now());
          this.schedule(record.id);
        }
      } catch { /* A failed store remains unresolved. */ }
    }
  }

  private unschedule(id: string): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }

  private schedule(id: string, retry = false): void {
    if (this.stopped) return;
    this.unschedule(id);
    const record = this.store.get(id);
    if (!record?.active || record.phase !== 'boost_accepted') return;
    if (this.store.speeches(id).some((item) => item.state === 'reserved' || item.state === 'inflight')) return;
    if (!record.deadline) return;
    const wait = retry ? RETRY_MS : Math.max(0, Date.parse(record.deadline) - this.now().getTime());
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.reconcile(id).catch(() => undefined);
    }, wait);
    timer.unref();
    this.timers.set(id, timer);
  }

  private retry(id: string): void {
    const count = (this.retries.get(id) ?? 0) + 1;
    this.retries.set(id, count);
    if (count <= MAX_READ_RETRIES) this.schedule(id, true);
  }

  private async resolveSerial(record: VolumeRecovery): Promise<string | undefined> {
    const body = await bounded(this.adapter.echoDevices(), READ_TIMEOUT_MS);
    if (!body || typeof body !== 'object' || !('devices' in body) || !Array.isArray(body.devices)) return undefined;
    const matches = body.devices.filter((item: unknown) =>
      item !== null && typeof item === 'object' && 'serialNumber' in item && typeof item.serialNumber === 'string'
      && volumeTargetDigest(item.serialNumber) === record.targetDigest && 'online' in item && item.online === true,
    ) as Array<{ serialNumber: string }>;
    return matches.length === 1 ? matches[0]?.serialNumber : undefined;
  }

  async reconcile(id: string): Promise<void> {
    if (this.stopped) return;
    let record: VolumeRecovery | undefined;
    try { record = this.store.get(id); } catch { return; }
    if (!record?.active || record.phase !== 'boost_accepted') return;
    if (this.store.speeches(id).some((item) => item.state === 'reserved' || item.state === 'inflight')) return;
    if (!record.deadline || Date.parse(record.deadline) > this.now().getTime()) { this.schedule(id); return; }
    let serial: string | undefined;
    try { serial = await this.resolveSerial(record); } catch { /* retry read only */ }
    if (this.stopped) return;
    if (!serial) { this.retry(id); return; }
    await this.locked(serial, async () => {
      if (this.stopped) return;
      try {
        const latest = this.store.get(id);
        if (!latest?.active || latest.phase !== 'boost_accepted') return;
        if (this.store.speeches(id).some((item) => item.state === 'reserved' || item.state === 'inflight')) return;
        if (!latest.deadline || Date.parse(latest.deadline) > this.now().getTime()) { this.schedule(id); return; }
        if (!this.policy.canRestore(serial, latest.original, latest.boost)) { this.retry(id); return; }
        const current = await bounded(this.adapter.mediaVolume(serial), READ_TIMEOUT_MS);
        if (this.stopped) return;
        if (current?.status !== 'available') { this.retry(id); return; }
        if (!this.policy.canRestore(serial, latest.original, latest.boost)) { this.retry(id); return; }
        if (current.level !== latest.boost) {
          this.store.transition(id, 'boost_accepted', 'conflict', this.now());
          return;
        }
        if (!this.store.transition(id, 'boost_accepted', 'restore_dispatched', this.now())) return;
        const response = await bounded(this.adapter.setVolume(serial, latest.original), WRITE_TIMEOUT_MS);
        if (this.stopped) return;
        const status = writeStatus(response);
        if (status !== 'accepted') {
          this.store.transition(id, 'restore_dispatched', status === 'failed' || status === 'not_dispatched' ? 'restore_failed' : 'restore_unknown', this.now());
          return;
        }
        if (!this.store.transition(id, 'restore_dispatched', 'restore_write_accepted', this.now())) return;
        await this.sleep(SETTLE_MS);
        if (this.stopped) return;
        const observed = await bounded(this.adapter.mediaVolume(serial), READ_TIMEOUT_MS);
        if (this.stopped) return;
        if (observed?.status === 'available' && observed.level === latest.original) {
          this.store.transition(id, 'restore_write_accepted', 'restored', this.now());
        }
      } catch {
        // The persisted dispatch marker prevents replay after any error.
      }
    });
  }

  close(): void {
    this.stopped = true;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

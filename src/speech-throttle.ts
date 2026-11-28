import type { DatabaseSync } from 'node:sqlite';

export class SpeechThrottle {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS speech_throttle_attempts (at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS speech_throttle_cooldown (id INTEGER PRIMARY KEY CHECK (id = 1), until_ms INTEGER NOT NULL);`);
  }

  blocked(now: number, limit: number, windowMs: number): boolean {
    const cooldown = this.db.prepare('SELECT until_ms AS untilMs FROM speech_throttle_cooldown WHERE id = 1').get() as { untilMs: number } | undefined;
    if (cooldown && cooldown.untilMs > now) return true;
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM speech_throttle_attempts WHERE at_ms > ?')
      .get(now - windowMs) as { count: number };
    return row.count >= limit;
  }

  reserve(now: number, limit: number, windowMs: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.blocked(now, limit, windowMs)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare('DELETE FROM speech_throttle_attempts WHERE at_ms <= ?').run(now - windowMs);
      this.db.prepare('INSERT INTO speech_throttle_attempts(at_ms) VALUES (?)').run(now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  cooldown(until: number): void {
    this.db.prepare(`INSERT INTO speech_throttle_cooldown(id, until_ms) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)`).run(until);
  }
}

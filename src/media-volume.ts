export type MediaVolume =
  | { status: 'available'; level: number; fetchedAt: string; freshness: 'unknown' }
  | { status: 'unavailable'; fetchedAt: string; freshness: 'unknown' };

export function parseMediaVolume(body: unknown, now: Date = new Date()): MediaVolume {
  const fetchedAt = now.toISOString();
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const data = body as Record<string, unknown>;
    const level = data.volume;
    if (data.stale !== true && data.cacheStatus !== 'stale'
      && typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 100) {
      return { status: 'available', level, fetchedAt, freshness: 'unknown' };
    }
  }
  return { status: 'unavailable', fetchedAt, freshness: 'unknown' };
}

/**
 * Feed freshness watchdog (R5).
 *
 * A live snapshot can keep arriving HTTP 200 while its payload timestamp stops
 * advancing — an upstream cache freezes, or a proxy serves the same stale body
 * forever. The layer already marks such a snapshot stale, but that only paints
 * a warning: the browser keeps polling the same frozen source. This module
 * turns "how old is the data" into a small, pure state machine so the app can
 * fail over after N consecutive stale polls instead of waiting indefinitely.
 *
 * Thresholds are deliberately longer than the OpenSky adaptive TTL (up to 300 s
 * when credits are scarce) so a slow-but-alive source is not abandoned.
 */
export const FEED_AGING_MS = 120_000;
export const FEED_STALE_MS = 240_000;
export const FEED_STALE_STREAK = 2;
/** Do not auto-hop again for this long after one failover. */
export const FEED_FAILOVER_COOLDOWN_MS = 10 * 60_000;

/**
 * @param {number|null} lastUpdate  epoch-ms of the source snapshot, or null
 * @param {number} nowMs
 * @param {number} previousStreak  consecutive stale assessments so far
 * @returns {{ageMs: number|null, level: 'fresh'|'aging'|'stale'|'unknown',
 *   staleStreak: number, shouldFailover: boolean}}
 */
export function assessFeedFreshness(lastUpdate, nowMs, previousStreak = 0) {
  const ageMs =
    Number.isFinite(lastUpdate) && Number.isFinite(nowMs)
      ? Math.max(0, nowMs - lastUpdate)
      : null;
  if (ageMs == null) {
    return {
      ageMs: null,
      level: 'unknown',
      staleStreak: 0,
      shouldFailover: false,
    };
  }
  if (ageMs >= FEED_STALE_MS) {
    const staleStreak = previousStreak + 1;
    return {
      ageMs,
      level: 'stale',
      staleStreak,
      shouldFailover: staleStreak >= FEED_STALE_STREAK,
    };
  }
  return {
    ageMs,
    level: ageMs >= FEED_AGING_MS ? 'aging' : 'fresh',
    staleStreak: 0,
    shouldFailover: false,
  };
}

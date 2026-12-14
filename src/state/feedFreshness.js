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
/** 同一源连续两拍返回 0 架才换源，避免一次瞬时空包把正常源踢掉。 */
export const FEED_EMPTY_STREAK = 2;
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

/**
 * 空包看门狗（R13）。
 *
 * HTTP 200 且快照时间新鲜，但 `states` 为空/只剩很少几行，是另一类掉线：
 * 上游回了一个健康响应壳子，内容却没了。只看时间戳永远发现不了。这里只在
 * “之前确实有过飞机，现在连续两拍为 0”时要求换源；从未有过数据的首次空包
 * 保持中性，交给现有错误/重试逻辑。
 *
 * @param {number|null} count 本拍接纳的飞机数
 * @param {number|null} baseline 之前见过的非零规模
 * @param {number} previousStreak 连续空包次数
 * @returns {{empty:boolean, emptyStreak:number, baseline:number|null,
 *   shouldFailover:boolean}}
 */
export function assessFeedVolume(count, baseline = 0, previousStreak = 0) {
  if (count == null) {
    return {
      empty: false,
      emptyStreak: 0,
      baseline: Number.isFinite(baseline) ? baseline : null,
      shouldFailover: false,
    };
  }
  const n = Number(count);
  if (!Number.isFinite(n) || n < 0) {
    return {
      empty: false,
      emptyStreak: 0,
      baseline: Number.isFinite(baseline) ? baseline : null,
      shouldFailover: false,
    };
  }
  const base = Number.isFinite(baseline) && baseline > 0 ? baseline : 0;
  if (n > 0) {
    return {
      empty: false,
      emptyStreak: 0,
      // 规模只升不降：区域视口正常增减不应把基线拉低。
      baseline: Math.max(base, n),
      shouldFailover: false,
    };
  }
  if (base === 0) {
    return {
      empty: true,
      emptyStreak: 0,
      baseline: null,
      shouldFailover: false,
    };
  }
  const emptyStreak = previousStreak + 1;
  return {
    empty: true,
    emptyStreak,
    baseline: base,
    shouldFailover: emptyStreak >= FEED_EMPTY_STREAK,
  };
}

/**
 * server/providers/common/source-chain.js — 有序主备数据源链。
 *
 * 目标不是再写一套 provider，而是把“主源失败/空结果 → 备用源”这段重复逻辑
 * 收敛成一个小工具：
 *   - 按 sources 顺序尝试，第一个通过 validate 的结果生效；
 *   - 每次尝试记录耗时、失败原因、最近成功时间；
 *   - 失败源进入短冷却，冷却期内直接跳过，避免上游已经 429/超时还继续打；
 *   - 返回实际生效源和 attempts，调用方可写 X-* 响应头或做诊断展示。
 *
 * 纯函数 + 可注入 fetch 的使用方式便于单测；本模块自身不发请求。
 */

const HEALTH_MAX_ENTRIES = 200;
const DEFAULT_COOLDOWN_MS = 30_000;
/** Histogram upper bounds in ms; the last entry is +Inf. */
export const SOURCE_DURATION_BUCKETS = Object.freeze([
  100, 250, 500, 1_000, 2_000, 4_000, 8_000, 16_000,
]);

/** @type {Map<string, SourceHealth>} */
const health = new Map();
/** @type {Map<string, SourceMetrics>} */
const metrics = new Map();

/**
 * @typedef {object} SourceMetrics
 * @property {string} capability
 * @property {string} source
 * @property {number} attempts
 * @property {number} ok
 * @property {number} failed
 * @property {number} skippedCooldown
 * @property {number} totalDurationMs
 * @property {number} maxDurationMs
 * @property {number[]} buckets
 * @property {number|null} lastAttemptAt
 * @property {number|null} lastOkAt
 */

/**
 * @typedef {object} SourceHealth
 * @property {string} capability
 * @property {string} source
 * @property {boolean} ok
 * @property {number} lastAttemptAt
 * @property {number|null} lastOkAt
 * @property {string|null} lastError
 * @property {number} lastDurationMs
 * @property {number} failures
 * @property {number} cooldownUntil
 */

function healthKey(capability, source) {
  return `${capability}:${source}`;
}

function recordMetric(capability, source, { ok, skipped, ms = 0 }) {
  const key = healthKey(capability, source);
  const previous = metrics.get(key);
  const now = Date.now();
  const entry = previous || {
    capability,
    source,
    attempts: 0,
    ok: 0,
    failed: 0,
    skippedCooldown: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
    buckets: new Array(SOURCE_DURATION_BUCKETS.length + 1).fill(0),
    lastAttemptAt: null,
    lastOkAt: null,
  };
  if (skipped) {
    entry.skippedCooldown += 1;
  } else {
    entry.attempts += 1;
    entry.lastAttemptAt = now;
    entry.totalDurationMs += Math.max(0, Number(ms) || 0);
    entry.maxDurationMs = Math.max(entry.maxDurationMs, Number(ms) || 0);
    const duration = Math.max(0, Number(ms) || 0);
    for (let i = 0; i < SOURCE_DURATION_BUCKETS.length; i++) {
      if (duration <= SOURCE_DURATION_BUCKETS[i]) entry.buckets[i] += 1;
    }
    entry.buckets[SOURCE_DURATION_BUCKETS.length] += 1;
    if (ok) {
      entry.ok += 1;
      entry.lastOkAt = now;
    } else {
      entry.failed += 1;
    }
  }
  metrics.set(key, entry);
}

function trimHealth() {
  if (health.size <= HEALTH_MAX_ENTRIES) return;
  const oldest = [...health.entries()]
    .sort((a, b) => a[1].lastAttemptAt - b[1].lastAttemptAt)
    .slice(0, health.size - HEALTH_MAX_ENTRIES);
  for (const [key] of oldest) health.delete(key);
}

/**
 * Record one source attempt. `ok:true` also clears cooldown and failure count.
 * A 404/empty result should normally be reported as ok:true (the source is
 * reachable, it simply has no row), so callers stay in control of semantics.
 *
 * @param {string} capability
 * @param {string} source
 * @param {{ok:boolean,error?:unknown,ms?:number,cooldownMs?:number}} result
 * @returns {SourceHealth}
 */
export function reportSourceResult(
  capability,
  source,
  { ok, error = null, ms = 0, cooldownMs = DEFAULT_COOLDOWN_MS } = {},
) {
  const key = healthKey(capability, source);
  const previous = health.get(key);
  const now = Date.now();
  const entry = {
    capability,
    source,
    ok: Boolean(ok),
    lastAttemptAt: now,
    lastOkAt: ok ? now : (previous?.lastOkAt ?? null),
    lastError: ok ? null : String(error || 'failed'),
    lastDurationMs: Math.max(0, Number(ms) || 0),
    failures: ok ? 0 : (previous?.failures || 0) + 1,
    cooldownUntil: ok ? 0 : now + Math.max(0, Number(cooldownMs) || 0),
  };
  health.set(key, entry);
  trimHealth();
  return entry;
}

/**
 * Remaining cooldown for a source, in milliseconds.
 * @param {string} capability
 * @param {string} source
 * @param {number} [now]
 * @returns {number}
 */
export function sourceCooldownRemaining(capability, source, now = Date.now()) {
  const entry = health.get(healthKey(capability, source));
  return Math.max(0, (entry?.cooldownUntil || 0) - now);
}

/** Snapshot for /api/sources/health or logs. Sorted by capability then source. */
export function sourceHealthSnapshot() {
  return [...health.values()]
    .sort(
      (a, b) =>
        a.capability.localeCompare(b.capability) ||
        a.source.localeCompare(b.source),
    )
    .map((entry) => ({ ...entry }));
}

/** Cumulative attempt metrics for /api/metrics (Prometheus text). */
export function sourceMetricsSnapshot() {
  return [...metrics.values()]
    .sort(
      (a, b) =>
        a.capability.localeCompare(b.capability) ||
        a.source.localeCompare(b.source),
    )
    .map((entry) => ({ ...entry, buckets: [...entry.buckets] }));
}

/** Test-only reset; keeps unit tests independent without exporting the Map. */
export function resetSourceHealth() {
  health.clear();
  metrics.clear();
}

/**
 * Compose a caller signal with a per-attempt timeout. AbortSignal.any is
 * available in Node >=20.3; the fallback keeps older runtimes working.
 * @param {AbortSignal|null|undefined} parent
 * @param {number} timeoutMs
 * @returns {AbortSignal}
 */
function withTimeout(parent, timeoutMs) {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  if (!parent) return timeout;
  if (typeof AbortSignal.any === 'function')
    return AbortSignal.any([parent, timeout]);
  const controller = new AbortController();
  const abort = () => controller.abort(parent.reason);
  if (parent.aborted) abort();
  else parent.addEventListener('abort', abort, { once: true });
  timeout.addEventListener('abort', () => controller.abort(timeout.reason), {
    once: true,
  });
  return controller.signal;
}

/**
 * Try sources in order until one returns a value accepted by validate.
 *
 * A source's `run({signal})` should throw on network/HTTP failure and return
 * `null`/`undefined` for “reachable but no data”; the latter is retried on the
 * next source but does not put the source into a long cooldown by itself unless
 * `cooldownOnEmpty` is set. This distinction matters for per-key lookups: one
 * missing callsign must not disable the whole provider for 30 s.
 *
 * @template T
 * @param {object} options
 * @param {string} options.capability
 * @param {Array<{id:string,run:(ctx:{signal:AbortSignal})=>Promise<T|null|undefined>,timeoutMs?:number,cooldownMs?:number,cooldownOnEmpty?:boolean}>} options.sources
 * @param {AbortSignal|null} [options.signal]
 * @param {number} [options.timeoutMs]
 * @param {(value:T|null|undefined)=>boolean} [options.validate]
 * @param {(attempt:object)=>void} [options.onAttempt]
 * @returns {Promise<{value:T|null,source:string|null,attempts:object[],degraded:boolean}>}
 */
export async function runSourceChain({
  capability,
  sources,
  signal = null,
  timeoutMs = 8_000,
  validate = (value) => value != null,
  onAttempt = null,
} = {}) {
  if (!capability || !Array.isArray(sources) || sources.length === 0) {
    throw new Error('runSourceChain requires capability and sources');
  }
  const attempts = [];
  for (const source of sources) {
    const sourceId = String(source.id || '').trim();
    if (!sourceId) continue;
    const cooldown = sourceCooldownRemaining(capability, sourceId);
    if (cooldown > 0) {
      const skipped = {
        source: sourceId,
        ok: false,
        skipped: 'cooldown',
        cooldownMs: cooldown,
      };
      attempts.push(skipped);
      recordMetric(capability, sourceId, { skipped: true });
      onAttempt?.({ capability, ...skipped });
      continue;
    }
    const started = Date.now();
    try {
      const value = await source.run({
        signal: withTimeout(signal, source.timeoutMs || timeoutMs),
      });
      if (!validate(value)) {
        const empty = {
          source: sourceId,
          ok: false,
          error: 'empty result',
          empty: true,
          ms: Date.now() - started,
        };
        attempts.push(empty);
        recordMetric(capability, sourceId, {
          ok: false,
          ms: empty.ms,
        });
        onAttempt?.({ capability, ...empty });
        if (source.cooldownOnEmpty) {
          reportSourceResult(capability, sourceId, {
            ok: false,
            error: 'empty result',
            ms: empty.ms,
            cooldownMs: source.cooldownMs ?? DEFAULT_COOLDOWN_MS,
          });
        }
        continue;
      }
      const ms = Date.now() - started;
      reportSourceResult(capability, sourceId, { ok: true, ms });
      recordMetric(capability, sourceId, { ok: true, ms });
      attempts.push({ source: sourceId, ok: true, ms });
      onAttempt?.({ capability, source: sourceId, ok: true, ms });
      return {
        value,
        source: sourceId,
        attempts,
        degraded: attempts.some((attempt) => !attempt.ok),
      };
    } catch (error) {
      const ms = Date.now() - started;
      const message =
        error?.name === 'TimeoutError'
          ? 'timeout'
          : String(error?.message || error);
      reportSourceResult(capability, sourceId, {
        ok: false,
        error: message,
        ms,
        cooldownMs: source.cooldownMs ?? DEFAULT_COOLDOWN_MS,
      });
      recordMetric(capability, sourceId, { ok: false, ms });
      const failed = {
        source: sourceId,
        ok: false,
        error: message,
        ms,
      };
      attempts.push(failed);
      onAttempt?.({ capability, ...failed });
    }
  }
  return { value: null, source: null, attempts, degraded: true };
}

/**
 * Static description of the chains wired in this app. Runtime health is
 * reported separately, so a chain can be documented even before it has been
 * exercised in the current process.
 */
export const SOURCE_CHAINS = Object.freeze({
  states: ['opensky', 'adsblol', 'adsbfi'],
  track: ['opensky', 'opensky-cache', 'local-sqlite'],
  route: ['adsbdb', 'hexdb', 'airlabs', 'aviationstack', 'flightinfo'],
  aircraft: ['adsbdb', 'hexdb', 'adsbfi'],
  'flight-history': ['opensky'],
  'airport-history': ['opensky'],
  'airport-ground': ['xplane-gateway'],
  'airport-notam': ['faa-nms'],
});

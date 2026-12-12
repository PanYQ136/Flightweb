/**
 * Bounded in-memory response cache for key-backed provider routes.
 *
 * - Positive entries and reachable-but-empty negatives carry separate TTLs:
 *   negatives expire fast so a reused callsign / airframe is not held missing.
 * - A single-flight Map dedupes concurrent misses for the same key; every
 *   waiter shares one upstream promise instead of fanning out.
 * - Eviction is LRU on the last-used stamp; the cache is process-local and
 *   intentionally not persisted (route bodies are cheap to refetch on restart).
 */

/**
 * @param {object} [options]
 * @param {number} [options.maxEntries]
 * @param {() => number} [options.now]
 */
export function createResponseCache({ maxEntries = 200, now = Date.now } = {}) {
  /** @type {Map<string, { at:number, ttlMs:number, negative:boolean, data:unknown, used:number }>} */
  const entries = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const inflight = new Map();

  /**
   * Read a non-expired entry; expired entries are purged on read.
   * @param {string} key
   * @returns {{ negative:boolean, data:unknown } | null}
   */
  function get(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (now() - entry.at >= entry.ttlMs) {
      entries.delete(key);
      return null;
    }
    entry.used = now();
    return { negative: entry.negative, data: entry.data };
  }

  /**
   * Store a result. A non-positive TTL means "do not cache" and is ignored.
   * @param {string} key
   * @param {unknown} data
   * @param {{ negative?: boolean, ttlMs: number }} options
   */
  function put(key, data, { negative = false, ttlMs } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    entries.set(key, { at: now(), ttlMs, negative, data, used: now() });
    trim();
  }

  function trim() {
    if (entries.size <= maxEntries) return;
    const excess = entries.size - maxEntries;
    const lruKeys = [...entries.keys()].sort(
      (a, b) => entries.get(a).used - entries.get(b).used,
    );
    for (const key of lruKeys.slice(0, excess)) entries.delete(key);
  }

  return {
    get,
    put,
    inflightGet: (key) => inflight.get(key),
    inflightSet: (key, promise) => inflight.set(key, promise),
    inflightDelete: (key) => inflight.delete(key),
    size: () => entries.size,
  };
}

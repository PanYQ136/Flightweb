/** Instance-owned military identity classification (amber tint + detail badge).
 * The dedicated military layer was retired; this registry only labels contacts. */
export function createMilitaryRegistry({ source, now = Date.now } = {}) {
  const MIL_POLL_INTERVAL_MS = 60000;
  /**
   * 一次失败后的重试间隔。上游不可达时（实测 adsb.lol 在部分网络下直接 502）
   * 旧逻辑每 60 s 仍会打一次必败请求；改为 5 min，恢复后自动回到 60 s 节奏。
   */
  const MIL_RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;

  /** @type {Set<string>} Lowercase ICAO24 hexes known to be military. */
  const _milIcaos = new Set();
  /** @type {number} Epoch ms of the last registry refresh (any source). */
  let _lastRefreshMs = 0;
  /** @type {number} Epoch ms of the last failed refresh; 0 = none. */
  let _lastFailureMs = 0;
  /** @type {boolean} A self-poll fetch is in flight. */
  let _polling = false;
  let currentSource = null;
  let lifetime = null;
  let releaseSource = null;

  const resetRefreshClock = () => {
    _lastRefreshMs = 0;
    _lastFailureMs = 0;
    _polling = false;
  };

  /** Replace the classification source and cancel its outstanding work. */
  function configureSource(nextSource, { signal } = {}) {
    if (typeof nextSource?.getSnapshot !== 'function')
      throw new TypeError('A snapshot source is required');
    releaseSource?.();
    const controller = new AbortController();
    lifetime = controller;
    currentSource = nextSource;
    _milIcaos.clear();
    resetRefreshClock();
    const release = () => {
      controller.abort();
      signal?.removeEventListener('abort', release);
      if (lifetime !== controller) return;
      currentSource = null;
      lifetime = null;
      releaseSource = null;
      _milIcaos.clear();
      resetRefreshClock();
    };
    releaseSource = release;
    if (signal?.aborted) release();
    else signal?.addEventListener('abort', release, { once: true });
    return release;
  }

  /**
   * Replaces/extends the known-military set from a fresh poll.
   * Adds only — transient dropouts from one poll must not declassify an
   * aircraft mid-session (the set stays small: a few hundred hexes).
   * @param {Iterable<string>} icaos - ICAO24 hexes from a /v2/mil response.
   * @returns {void}
   */
  function registerMilitaryIcaos(icaos) {
    for (const icao of icaos || []) {
      const hex = String(icao || '')
        .trim()
        .toLowerCase();
      if (hex) _milIcaos.add(hex);
    }
    _lastRefreshMs = now();
  }

  /**
   * Whether an aircraft is known military.
   * @param {string} icao24 - ICAO24 hex (any case).
   * @returns {boolean}
   */
  function isMilitaryIcao(icao24) {
    return _milIcaos.has(String(icao24 || '').toLowerCase());
  }

  /** Refresh known identities from the configured source.
   * A failed or cancelled request retains the current set and never swaps sources. */
  async function refreshMilitaryRegistryIfStale() {
    if (!currentSource || !lifetime || lifetime.signal.aborted) return;
    // 成功后 60 s 一刷；失败后按更长的间隔重试（不每分钟打一次必败请求）。
    const sinceFailure = _lastFailureMs > _lastRefreshMs;
    const intervalMs = sinceFailure
      ? MIL_RETRY_AFTER_FAILURE_MS
      : MIL_POLL_INTERVAL_MS;
    const lastMs = sinceFailure ? _lastFailureMs : _lastRefreshMs;
    if (_polling || now() - lastMs < intervalMs) return;
    const owner = lifetime;
    const requestSource = currentSource;
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(10000)]);
    _polling = true;
    try {
      const ids =
        typeof requestSource.getIdentities === 'function'
          ? await requestSource.getIdentities({}, { signal })
          : (await requestSource.getSnapshot({}, { signal })).records.map(
              (record) => record.id,
            );
      signal.throwIfAborted();
      if (lifetime !== owner) return;
      if (!Array.isArray(ids))
        throw new TypeError('Expected aircraft identities');
      registerMilitaryIcaos(ids);
      _lastFailureMs = 0;
    } catch {
      // Keep the existing classification through source outages.
      if (lifetime === owner) _lastFailureMs = now();
    } finally {
      if (lifetime === owner) _polling = false;
    }
  }
  function dispose() {
    releaseSource?.();
    _milIcaos.clear();
    resetRefreshClock();
  }
  if (source) configureSource(source);
  return {
    configureSource,
    dispose,
    registerMilitaryIcaos,
    isMilitaryIcao,
    refreshMilitaryRegistryIfStale,
  };
}

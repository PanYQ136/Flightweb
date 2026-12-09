import { createFlightSource } from '../../sources/live/standalone.js';
import { createDemoFlightSource } from '../../sources/demo/index.js';
import { FEED_IDS } from '../../state/feedChain.js';

/**
 * Flight-source adapter.
 *
 * Keeps live/demo construction out of the application root and out of the
 * layer module. A source is stateful (AbortController, caches), so every source
 * switch constructs a fresh instance instead of reusing the previous one.
 * R1：live 侧再分四个可选 feed（opensky/adsblol/adsbfi），demo 独立。
 */
export function createSourceFor(mode, { count = null, feed = 'opensky' } = {}) {
  if (mode === 'demo') {
    return createDemoFlightSource(
      Number.isFinite(count) && count > 1 ? { count } : {},
    );
  }
  return createFlightSource({
    feed: FEED_IDS.includes(feed) ? feed : 'opensky',
  });
}

/** Initial source from `?demo=...` / `?src=...`; live+opensky is the default. */
export function selectFlightSource() {
  const search = globalThis.location?.search;
  const params =
    typeof search === 'string' && search.length > 1
      ? new URLSearchParams(search)
      : new URLSearchParams();
  const raw = params.get('demo');
  if (raw != null && raw !== '0' && raw !== 'false') {
    const count = Number.parseInt(raw, 10);
    return createSourceFor('demo', { count });
  }
  const src = String(params.get('src') || '').toLowerCase();
  return createSourceFor('live', {
    feed: FEED_IDS.includes(src) ? src : 'opensky',
  });
}

/** URL 初始 feed（app 状态与 chip 菜单共用）。 */
export function selectInitialFeed() {
  const search = globalThis.location?.search;
  const params =
    typeof search === 'string' && search.length > 1
      ? new URLSearchParams(search)
      : new URLSearchParams();
  const raw = params.get('demo');
  if (raw != null && raw !== '0' && raw !== 'false') return 'demo';
  const src = String(params.get('src') || '').toLowerCase();
  return FEED_IDS.includes(src) ? src : 'opensky';
}

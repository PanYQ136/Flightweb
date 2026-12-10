import { createFlightSource } from '../../sources/live/standalone.js';
import { createDemoFlightSource } from '../../sources/demo/index.js';
import { NEAR_MODULE } from '../../layers/flights/assets/nearAssets.js';
import { FEED_IDS } from '../../state/feedChain.js';

/** `?showcase=1`：每种近景机型补一架低空演示机，供应用内逐型实飞验收。 */
function showcaseTypeCodes() {
  return Object.keys(NEAR_MODULE.types).map((key) => key.toUpperCase());
}

/**
 * Flight-source adapter.
 *
 * Keeps live/demo construction out of the application root and out of the
 * layer module. A source is stateful (AbortController, caches), so every source
 * switch constructs a fresh instance instead of reusing the previous one.
 * R1：live 侧再分四个可选 feed（opensky/adsblol/adsbfi），demo 独立。
 */
export function createSourceFor(
  mode,
  { count = null, feed = 'opensky', showcase = false } = {},
) {
  if (mode === 'demo') {
    return createDemoFlightSource({
      ...(Number.isFinite(count) && count > 1 ? { count } : {}),
      ...(showcase ? { showcaseTypes: showcaseTypeCodes() } : {}),
    });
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
    return createSourceFor('demo', {
      count,
      showcase: params.get('showcase') === '1',
    });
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

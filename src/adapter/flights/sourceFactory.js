import { createFlightSource } from '../../sources/live/standalone.js';
import { createDemoFlightSource } from '../../sources/demo/index.js';
import { NEAR_MODULE } from '../../layers/flights/assets/nearAssets.js';
import FSLTL_BAKED from '../../layers/flights/assets/fsltlBakedLiveries.json' with { type: 'json' };
import FSLTL_TEXTURES from '../../layers/flights/assets/fsltlTextures.json' with { type: 'json' };
import { FEED_IDS } from '../../state/feedChain.js';

/** `?showcase=1`：每种近景机型补一架低空演示机，供应用内逐型实飞验收。 */
function showcaseTypeCodes() {
  return Object.keys(NEAR_MODULE.types).map((key) => key.toUpperCase());
}

/** 已确认可用的真实航司覆盖（其余族从 baked/贴图清单自动选首个）。 */
const SHOWCASE_LIVERY_OVERRIDES = Object.freeze({
  A388: 'ANA',
  B789: 'SVA',
  B744: 'DLH',
  SU95: 'AFL',
  SF34: 'AFL',
  SF34F: 'AFL',
});

/**
 * `?showcase=1&livery=1`：逐型验收改用真实涂装，避免全队 SHW 白模把
 * 贴图/UV 问题遮住。只在显式请求时启用，默认仍走白模以保持首屏轻量。
 */
function showcaseAirlines(params = null) {
  const out = {};
  const forcedType = String(params?.get?.('liveryType') || '').toUpperCase();
  const forcedAirline = String(
    params?.get?.('liveryAirline') || '',
  ).toUpperCase();
  if (forcedType && forcedAirline) out[forcedType] = forcedAirline;
  for (const [key, type] of Object.entries(NEAR_MODULE.types)) {
    const typeCode = String(type.family || key).toUpperCase();
    if (forcedType && typeCode === forcedType) continue;
    const override = SHOWCASE_LIVERY_OVERRIDES[typeCode];
    if (override) {
      out[typeCode] = override;
      continue;
    }
    const textureFamily = String(type.textureFamily || type.family || key);
    const prefix = `${textureFamily}_`;
    // 优先找有裸图 / _NC / _VA 的航司；只有 _VTSM 的涂装 UV 属于特殊
    // 机身，不能拿来当通用底模验收样本。
    const hit = FSLTL_TEXTURES.find((name) => {
      const stem = name.replace(/\.(png|webp)$/i, '');
      if (!stem.startsWith(prefix)) return false;
      const code = stem.slice(prefix.length);
      // 呼号解析只认 3 个字母开头的航司码；9AFLY 这类数字开头会解析
      // 失败，验收机就会退回白模。
      return (
        /^[A-Z]{3}/.test(code) &&
        (!code.includes('_') || /_(NC|VA)$/.test(code))
      );
    });
    if (hit) {
      const code = hit.replace(/\.(png|webp)$/i, '').slice(prefix.length);
      out[typeCode] = code.split('_')[0];
      continue;
    }
    const baked = FSLTL_BAKED[typeCode];
    if (Array.isArray(baked) && baked.length) {
      const exact = baked.find((code) => !code.includes('_')) || baked[0];
      out[typeCode] = String(exact).split('_')[0];
    }
  }
  return out;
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
  {
    count = null,
    feed = 'opensky',
    showcase = false,
    showcaseLivery = false,
  } = {},
) {
  if (mode === 'demo') {
    return createDemoFlightSource({
      ...(Number.isFinite(count) && count > 1 ? { count } : {}),
      ...(showcase ? { showcaseTypes: showcaseTypeCodes() } : {}),
      ...(showcase && showcaseLivery
        ? {
            showcaseAirlines: showcaseAirlines(
              new URLSearchParams(globalThis.location?.search || ''),
            ),
          }
        : {}),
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
      showcaseLivery: params.get('livery') === '1',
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

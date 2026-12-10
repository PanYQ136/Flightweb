/**
 * Livery routing: (model family, airline) → a GLB whose texture set is that
 * airline's paint.
 *
 * The renderer only ever needs a URL, so liveries are separate GLBs produced by
 * `tools/paint_livery.py` / `tools/bake_csl_liveries.py` / `tools/build-livery-glb.mjs`
 * (same mesh, swapped atlas — one file per airline).
 * They are loaded on demand, only for aircraft that already won a 3D model slot,
 * and cached by `family:airline` for the session.
 *
 * `LIVERY_MANIFEST` lists what actually exists on disk. It is generated, never
 * hand-edited: a listed-but-missing file would 404 and push the contact back to
 * a 2D icon, which is worse than showing the base paint. Regenerate with
 *   node tools/build-livery-manifest.mjs
 * after dropping new GLBs into `public/models/liveries/<family>/<airline>.glb`.
 */

import { LIVERY_MANIFEST } from '../domain/liveryManifest.js';

export { LIVERY_MANIFEST };

/**
 * Colour blend for a liveried model. The base fleet deliberately renders at
 * 0.94 (near-white, "abstracted"), which would erase every livery; a painted
 * airframe keeps ~82% of its texture instead.
 */
export const LIVERY_COLOR_BLEND_AMOUNT = 0.18;

const MAX_CACHE = 512;
const MAX_MISSING = 512;

/** `${family}:${airline}` → url, plus a negative set so misses are not retried. */
const urlCache = new Map();
const missing = new Set();

/**
 * Fresh-clone guard. Livery art is generated locally from licensed textures and
 * kept locally with the project (self-use only); never push it to any remote.
 * A machine that has the code but not the art would 404 once
 * per (family, airline) it ever asks for — dozens of stray requests and a console
 * full of noise for the whole session. `probeLiveryAssets()` asks the host about
 * ONE known livery first; a 404 there means the tree is absent, and every lookup
 * short-circuits to base paint instead of learning that fact one 404 at a time.
 */
let assetsAbsent = false;

function manifestFor(family) {
  const list = LIVERY_MANIFEST[family];
  return Array.isArray(list) ? list : null;
}

/**
 * Livery GLB for one airframe + airline, or null when the base paint should be
 * used. O(1) after the first call; a miss is remembered for the session.
 * @param {string} family model key, e.g. `a320`
 * @param {string|null} airlineIcao ICAO airline code, e.g. `CCA`
 */
/**
 * 无 UV 家族：底模网格缺 TEXCOORD_0，任何贴图都贴不上，且 Cesium 在
 * 「model color MIX + 无 texcoord」组合下会生成引用未声明 v_texCoord_0 的
 * 片段着色器 → 编译失败 → 整个渲染器停摆（实测 chrome/ego 均崩）。
 * 与 B747 系同属资产硬边界：路由层直接拒发涂装 URL，只走底漆。
 * 名单由 tools 扫描生成物核对（2026-11-19：3375 中 500 个缺 UV）。
 */
const NO_UV_FAMILIES = new Set(['ask21', 'atr72', 'mq9', 'b787', 'b747']);

/** R6：该家族底模缺 TEXCOORD_0 —— 选中态也不许强套涂装（UI 据此标"无贴图"）。 */
export function isNoUvFamily(family) {
  return NO_UV_FAMILIES.has(family);
}

/**
 * R6/C2 示意涂装兜底：呼号查不到航司（或未富化）时，选中机用同家族
 * 确定性代表航司的涂装——固定优先级表与 manifest 交集取首个，否则
 * manifest 首项。纯确定性（无缓存、无副作用、可单测）；assetsAbsent
 * 或家族 manifest 为空时返回 null（上层走 selectedBase 白模兜底）。
 * 不写 urlCache/missing：示意 URL 的 404 由渲染层 liveryMisses 兜底。
 */
const GUESS_PRIORITY = ['CCA', 'AAL', 'UAL', 'BAW', 'AFR', 'DLH', 'UAE', 'JAL'];

export function guessLiveryUrl(family) {
  if (assetsAbsent) return null;
  if (!family || NO_UV_FAMILIES.has(family)) return null;
  const list = manifestFor(family);
  if (!list || !list.length) return null;
  const hit = GUESS_PRIORITY.find((c) => list.includes(c));
  const code = hit || String(list[0]).toUpperCase();
  return `/models/liveries/${family}/${code}.glb`;
}

export function liveryModelUrl(family, airlineIcao) {
  if (assetsAbsent) return null;
  if (!family || !airlineIcao) return null;
  if (NO_UV_FAMILIES.has(family)) return null;
  // 增强 C：同品牌别名（货运分部与母公司共用标识）——SQC→SIA，避免
  // manifest 里缺分部条目时静默回退底漆。AIB 是 Airbus 试飞（与 AIC 印度航空
  // 仅共用 IATA AI），绝不能把试飞机涂成印度航空，故不设别名。
  const ALIAS = { SQC: 'SIA' };
  const raw = String(airlineIcao).toUpperCase();
  const code = ALIAS[raw] || raw;
  const key = `${family}:${code}`;
  if (urlCache.has(key)) return urlCache.get(key);
  if (missing.has(key)) return null;
  const list = manifestFor(family);
  if (!list || !list.includes(code)) {
    missing.add(key);
    if (missing.size > MAX_MISSING) missing.delete(missing.keys().next().value);
    return null;
  }
  const url = `/models/liveries/${family}/${code}.glb`;
  if (urlCache.size >= MAX_CACHE) urlCache.clear();
  urlCache.set(key, url);
  return url;
}

/** Force/read the "no livery art on this host" decision (probe result or tests). */
export function setLiveryAssetsAbsent(absent) {
  assetsAbsent = !!absent;
}

/** One livery URL the manifest promises exists — the probe target. Null if empty. */
export function liveryProbeUrl() {
  for (const family of Object.keys(LIVERY_MANIFEST)) {
    const list = manifestFor(family);
    if (list && list.length)
      return `/models/liveries/${family}/${String(list[0]).toUpperCase()}.glb`;
  }
  return null;
}

/**
 * Ask the static host whether livery art exists at all, so a clone without it
 * pays ONE request instead of one 404 per (family, airline).
 *
 * Only "not there" demotes the tree (404/410, or an empty manifest): a network
 * error, timeout or 5xx leaves the manifest authoritative, because a flaky link
 * must not cost a correctly-installed session all of its paint.
 *
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] fetch-compatible implementation.
 * @param {(url: string) => string} [options.resolveUrl] base-URL resolver.
 * @param {AbortSignal} [options.signal] layer lifetime; abort leaves the probe mute.
 * @param {number} [options.timeoutMs] per-attempt timeout.
 * @returns {Promise<boolean>} true when the art tree is known to be missing.
 */
export async function probeLiveryAssets({
  fetchImpl = (...args) => fetch(...args),
  resolveUrl = (url) => url,
  signal,
  timeoutMs = 4000,
} = {}) {
  const probeUrl = liveryProbeUrl();
  if (!probeUrl) {
    assetsAbsent = true;
    return true;
  }
  const attempt = async (method) => {
    const response = await fetchImpl(resolveUrl(probeUrl), {
      method,
      cache: 'no-store',
      signal: AbortSignal.any(
        [signal, AbortSignal.timeout(timeoutMs)].filter(Boolean),
      ),
    });
    // A HEAD that the host refuses says nothing about the file itself.
    if (
      method === 'HEAD' &&
      (response?.status === 405 || response?.status === 501)
    )
      return null;
    return response?.status ?? 0;
  };
  try {
    const status = (await attempt('HEAD')) ?? (await attempt('GET'));
    if (status === 404 || status === 410) {
      assetsAbsent = true;
      return true;
    }
    return false;
  } catch {
    return false; // unknown: the per-URL 404 path still covers it
  }
}

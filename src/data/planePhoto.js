/**
 * Planespotters 机体照片：运行时取远端原始图片地址，零本地落盘。
 *
 * 数据源：planespotters 官方公开 API（唯一来源）
 *   GET https://api.planespotters.net/pub/photos/hex/<icao24>
 *
 * 2026-11-24 变更：上游开始强制"服务端 User-Agent 必须带联系 URL/邮箱"，
 * 浏览器 UA 一律 403（实测，JSONP 回调同样被拒），浏览器直连因此永久失败。
 * 改为经本工程同源端点 /api/photo-meta 取照片元数据——服务端只带合规 UA
 * 转发这一次 JSON 请求（内存短缓存，不写任何本地文件、不下载图片）；
 * 图片仍由浏览器直接从官方图床加载接口返回的原始地址。
 *
 * 约束（用户 2026-11-22 需求）：只使用接口返回的原始图片地址，运行时实时读取；
 * 不下载、不复制、不缓存、不生成备份到任何本地文件、数据库或静态资源目录。
 * 本模块因此只产出 URL 与解析响应，不做任何持久化。
 */

const API_BASE = 'https://api.planespotters.net/pub/photos/hex/';

/** hex → planespotters 照片 API 地址（上游真源，纯函数，供详情模型/工具上报）。 */
export function photoApiUrl(hex) {
  return `${API_BASE}${encodeURIComponent(String(hex || '').toLowerCase())}`;
}

/**
 * hex → 本工程同源的照片元数据端点（见 server/providers/aircraft/photo.js
 * 的 photoMetaProxy：只转发上游 JSON，不落地）。
 * @param {string} hex icao24
 */
export function photoMetaUrl(hex) {
  return `/api/photo-meta?hex=${encodeURIComponent(
    String(hex || '').toLowerCase(),
  )}`;
}

/** 一架机最多尝试的图片地址数：每张照片先试 thumbnail_large，再试原图。 */
const MAX_PHOTO_CANDIDATES = 6;

/**
 * API 响应 → 照片候选条目（保留 planespotters 的署名与详情链接）。
 * 每张照片优先 thumbnail_large（420×280，适配详情卡），其次原图 src；
 * 每个 entry 只保留一个可用 src，避免同一张照片重复入队。
 * @returns {Array<{src:string, photographer:string|null, link:string|null}>}
 */
export function pickPhotoEntries(payload) {
  const list = Array.isArray(payload?.photos) ? payload.photos : [];
  const out = [];
  const seen = new Set();
  for (const photo of list) {
    const src = [photo?.thumbnail_large?.src, photo?.src].find(
      (u) => typeof u === 'string' && /^https:\/\//i.test(u),
    );
    if (!src || seen.has(src)) continue;
    seen.add(src);
    out.push({
      src,
      photographer:
        typeof photo?.photographer === 'string' && photo.photographer.trim()
          ? photo.photographer.trim()
          : null,
      link:
        typeof photo?.link === 'string' && /^https:\/\//i.test(photo.link)
          ? photo.link
          : null,
    });
    if (out.length >= MAX_PHOTO_CANDIDATES) break;
  }
  return out;
}

/**
 * API 响应 → 原始图片 URL 候选列表（纯函数，可单测）。
 * 每张照片优先 thumbnail_large（420×280，适配 64×44 详情卡），其次原图 src；
 * 按照片顺序展开。加载失败时卡片顺延到下一张，全部失败才走 CSS 占位。
 * 无照片（photos=[]）返回空数组。
 * @returns {string[]}
 */
export function pickPhotoCandidates(payload) {
  const list = Array.isArray(payload?.photos) ? payload.photos : [];
  const out = [];
  for (const photo of list) {
    for (const u of [photo?.thumbnail_large?.src, photo?.src]) {
      if (typeof u === 'string' && /^https:\/\//i.test(u)) out.push(u);
    }
    if (out.length >= MAX_PHOTO_CANDIDATES) break;
  }
  return out.slice(0, MAX_PHOTO_CANDIDATES);
}

/**
 * API 响应 → 首选原始图片 URL（纯函数，可单测）。
 * 无照片或地址非法返回 null，由卡片走 CSS 占位。
 */
export function pickPhotoSrc(payload) {
  const first = pickPhotoCandidates(payload)[0];
  if (first) return first;
  // 没有大图时退到小缩略图，聊胜于无。
  const thumb = payload?.photos?.[0]?.thumbnail?.src;
  return typeof thumb === 'string' && /^https:\/\//i.test(thumb) ? thumb : null;
}

async function requestPhotoPayload(hex, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(photoMetaUrl(hex), {
      signal: opts.signal,
      cache: 'no-store',
    });
    if (!res?.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * 运行时取照片候选条目：经同源元数据端点（浏览器无法直连上游，见文件头）。
 * 网络失败 / 无图 / 非 2xx 一律返回空数组（卡片走占位），不抛错、不重试、不落地。
 * @param {string} hex icao24
 * @param {{fetchImpl?: typeof fetch, signal?: AbortSignal}} [opts] 可注入，便于单测
 * @returns {Promise<Array<{src:string, photographer:string|null, link:string|null}>>}
 */
export async function fetchPhotoEntries(hex, opts = {}) {
  const payload = await requestPhotoPayload(hex, opts);
  return payload ? pickPhotoEntries(payload) : [];
}

/**
 * 运行时取原图 URL 候选列表（兼容旧调用方）。
 * @param {string} hex icao24
 * @param {{fetchImpl?: typeof fetch, signal?: AbortSignal}} [opts] 可注入，便于单测
 * @returns {Promise<string[]>}
 */
export async function fetchPhotoCandidates(hex, opts = {}) {
  const payload = await requestPhotoPayload(hex, opts);
  return payload ? pickPhotoCandidates(payload) : [];
}

/**
 * 运行时取首选原图 URL（兼容旧调用方）：等价于 fetchPhotoCandidates 的首项。
 * 失败 / 无图返回 null。
 * @param {string} hex icao24
 * @param {{fetchImpl?: typeof fetch, signal?: AbortSignal}} [opts]
 * @returns {Promise<string|null>}
 */
export async function fetchPhotoSrc(hex, opts = {}) {
  const [first] = await fetchPhotoCandidates(hex, opts);
  return first ?? null;
}

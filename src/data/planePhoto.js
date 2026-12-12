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
 * Planespotters 图片仍由浏览器从官方图床加载；Airport-Data 图片有防盗链，
 * 元数据里的 src 已改写成同源 /api/airport-photo 流式代理（不落盘）。
 *
 * 约束（用户 2026-11-22 需求）：Planespotters 只使用接口返回的原始图片地址，运行时
 * 实时读取；Airport-Data 因防盗链改走同源流式代理。两者都不复制、不缓存、不生成
 * 备份到任何本地文件、数据库或静态资源目录。
 * 本模块因此只产出 URL 与解析响应，不做任何持久化。
 */

const API_BASE = 'https://api.planespotters.net/pub/photos/hex/';

/** 从 Planespotters 详情链接取 slug（末段，去掉 query）。 */
function photoSlug(link) {
  if (typeof link !== 'string') return '';
  return link.split('/').pop().split('?')[0].toLowerCase();
}

function normalizeRegistration(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

/** 展示地址：Planespotters 图床 https，或 Airport-Data 的同源代理路径。 */
function isPhotoDisplaySrc(value) {
  return (
    typeof value === 'string' &&
    (/^https:\/\//i.test(value) || /^\/api\/airport-photo\?url=/i.test(value))
  );
}

/**
 * 照片是否与当前注册号对得上。
 * Airport-Data 由服务端返回已核验的 registration；Planespotters 没有该字段，
 * 继续用详情链接 slug 前缀校验。注册号缺失时一律不显示。
 */
export function photoMatchesRegistration(entry, registration) {
  const reg = normalizeRegistration(registration).toLowerCase();
  if (!reg) return false;
  const declared = normalizeRegistration(entry?.registration).toLowerCase();
  if (declared) return declared === reg;
  const slug = photoSlug(entry?.link);
  if (!slug.startsWith(reg)) return false;
  const next = slug[reg.length];
  return next === undefined || next === '-';
}

/**
 * 只保留与当前注册号对得上的照片条目。注册号缺失时全部丢弃，卡片走占位。
 * @param {Array<{src:string, photographer:string|null, link:string|null, source?:string, registration?:string|null}>} entries
 * @param {string|null} registration
 */
export function filterPhotoEntriesByRegistration(entries, registration) {
  if (!Array.isArray(entries) || !registration) return [];
  return entries.filter((entry) =>
    photoMatchesRegistration(entry, registration),
  );
}

/** hex → planespotters 照片 API 地址（上游真源，纯函数，供详情模型/工具上报）。 */
export function photoApiUrl(hex) {
  return `${API_BASE}${encodeURIComponent(String(hex || '').toLowerCase())}`;
}

/**
 * hex → 本工程同源的照片元数据端点（见 server/providers/aircraft/photo.js
 * 的 photoMetaProxy：Planespotters 为主，Airport-Data 为严格校验后的兜底）。
 * @param {string} hex icao24
 * @param {string|null} [registration] 当前注册号；用于过滤和兜底查询
 */
export function photoMetaUrl(hex, registration) {
  const query = `hex=${encodeURIComponent(String(hex || '').toLowerCase())}`;
  const reg = String(registration || '').trim();
  return reg
    ? `/api/photo-meta?${query}&reg=${encodeURIComponent(reg)}`
    : `/api/photo-meta?${query}`;
}

/** 一架机最多尝试的图片地址数：每张照片先试 thumbnail_large，再试原图。 */
const MAX_PHOTO_CANDIDATES = 6;

/**
 * API 响应 → 照片候选条目（保留署名、来源与详情链接）。
 * 每张照片优先 thumbnail_large（420×280，适配详情卡），其次原图 src；
 * 每个 entry 只保留一个可用 src，避免同一张照片重复入队。
 * @returns {Array<{src:string, photographer:string|null, link:string|null, source:string, registration:string|null}>}
 */
export function pickPhotoEntries(payload) {
  const list = Array.isArray(payload?.photos) ? payload.photos : [];
  const fallbackSource =
    typeof payload?.source === 'string' && payload.source.trim()
      ? payload.source.trim()
      : 'Planespotters';
  const out = [];
  const seen = new Set();
  for (const photo of list) {
    const src = [photo?.thumbnail_large?.src, photo?.src].find(
      isPhotoDisplaySrc,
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
      source:
        typeof photo?.source === 'string' && photo.source.trim()
          ? photo.source.trim()
          : fallbackSource,
      registration:
        typeof photo?.registration === 'string' && photo.registration.trim()
          ? photo.registration.trim()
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
  const seen = new Set();
  for (const photo of list) {
    for (const u of [photo?.thumbnail_large?.src, photo?.src]) {
      if (!isPhotoDisplaySrc(u) || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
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
  return isPhotoDisplaySrc(thumb) ? thumb : null;
}

async function requestPhotoPayload(hex, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(photoMetaUrl(hex, opts.registration), {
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
 * @param {{fetchImpl?: typeof fetch, signal?: AbortSignal, registration?: string|null}} [opts] 可注入，便于单测；registration 用于兜底查询和过滤
 * @returns {Promise<Array<{src:string, photographer:string|null, link:string|null, source:string, registration:string|null}>>}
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

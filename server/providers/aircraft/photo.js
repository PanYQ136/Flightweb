/**
 * server/providers/aircraft/photo.js — 机体照片代理（磁盘缓存 + 负缓存 + 缺图占位）。
 *
 * 从 FlightMap 合并而来。Planespotters 不可用（403/限流/无图）或照片注册号不匹配
 * 时，照片元数据会尝试 Airport-Data（先 ac_info 核验注册号，再取缩略图）；
 * 图片二进制不转存：Planespotters 由浏览器直连官方图床，Airport-Data 有防盗链，
 * 改由同源 /api/airport-photo 流式转发（只经过内存，不写磁盘）。改造点：内联
 * fetchJson，去掉对 FlightMap 私有 util.js 的依赖，保持零第三方依赖 + Vite/Connect
 * 双入口插件风格。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { createLruCache } from '../common/lru.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import {
  coalesceProxyRequest,
  readResponseBytesCapped,
  readResponseJsonCapped,
  readResponseTextCapped,
} from '../common/http.js';
import {
  PHOTO_IMAGE_TIMEOUT_MS,
  PHOTO_JSON_TIMEOUT_MS,
  PHOTO_META_TIMEOUT_MS,
} from '../common/timeouts.js';
import {
  airportDataImageAllowed,
  airportDataProxySrc,
} from './airportDataImage.js';

const UA_IMG =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
// planespotters photo API 要求 UA 携带联系 URL/邮箱，否则一律 403
// （实测："Server User-Agent strings must include a contact URL or email"）。
// B-10：不再内嵌个人邮箱，改为项目名 + 项目联系 URL（仍满足上游 contact 要求）。
const UA_API = 'flight-web/1.0 (contact: https://github.com/local/flight-web)';

export const PLACEHOLDER_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

// B-9：原模块级 NEG_TTL_MS 与 photoMetaProxy 内同名常量互相遮蔽；
// 分别改名，语义不变（磁盘照片负缓存 24h / 元数据失败短存 60s）。
const PHOTO_NEG_TTL_MS = 24 * 3600 * 1000;

/** B-8：照片元数据 JSON 一次响应约几 KB，2 MiB 是硬上限。 */
const PHOTO_JSON_MAX_BYTES = 2 * 1024 * 1024;

async function fetchJson(url, timeoutMs = PHOTO_JSON_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': UA_API, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
    // B-8：带字节封顶的读取，异常大的上游响应不会整包进内存。
    return await readResponseJsonCapped(
      res,
      PHOTO_JSON_MAX_BYTES,
      controller.signal,
    );
  } finally {
    clearTimeout(timer);
  }
}

const PHOTO_DISK_MAX_FILES = 2000;
const PHOTO_DISK_MAX_BYTES = 200 * 1024 * 1024;
const PHOTO_DISK_PRUNE_INTERVAL_MS = 30_000;

/**
 * @param {{ root: string, maxFiles?: number, maxBytes?: number }} options 工程根目录（photos 落在 <root>/data/photos）
 */
export function createPhoto({
  root,
  maxFiles = PHOTO_DISK_MAX_FILES,
  maxBytes = PHOTO_DISK_MAX_BYTES,
} = {}) {
  const dir = path.join(root, 'data', 'photos');
  /** @type {Map<string, number>} */
  const negative = new Map();
  const inFlight = new Map();
  let lastPruneMs = 0;
  let pruning = null;

  async function pruneDiskQuota() {
    const now = Date.now();
    if (now - lastPruneMs < PHOTO_DISK_PRUNE_INTERVAL_MS) return;
    if (pruning) return pruning;
    lastPruneMs = now;
    pruning = (async () => {
      try {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        const files = [];
        let totalBytes = 0;
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.jpg')) continue;
          const filePath = path.join(dir, entry.name);
          try {
            const st = await fsp.stat(filePath);
            totalBytes += st.size;
            files.push({ filePath, size: st.size, mtimeMs: st.mtimeMs });
          } catch {
            /* ignore vanished file */
          }
        }
        if (files.length <= maxFiles && totalBytes <= maxBytes) return;
        files.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const targetFiles = Math.floor(maxFiles * 0.8);
        const targetBytes = Math.floor(maxBytes * 0.8);
        let remainingFiles = files.length;
        for (const item of files) {
          if (remainingFiles <= targetFiles && totalBytes <= targetBytes) break;
          try {
            await fsp.unlink(item.filePath);
            remainingFiles -= 1;
            totalBytes -= item.size;
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* dir may not exist yet */
      } finally {
        pruning = null;
      }
    })();
    return pruning;
  }

  function placeholder(state) {
    return { buf: PLACEHOLDER_GIF, type: 'image/gif', state };
  }

  // planespotters API 返回的缩略图落在 t.plnspttrs.net（官方图床），
  // 不带这个域则整条在线照片链路必然失败（实测 200/image/jpeg 可下载）。
  function parseAllowedUrl(raw, base) {
    let parsed;
    try {
      parsed = new URL(String(raw), base);
    } catch {
      throw new Error('img bad-src');
    }
    const host = parsed.hostname.toLowerCase();
    const allowed =
      parsed.protocol === 'https:' &&
      (host === 'planespotters.net' ||
        host.endsWith('.planespotters.net') ||
        host === 'plnspttrs.net' ||
        host.endsWith('.plnspttrs.net') ||
        host === 'airport-data.com' ||
        host.endsWith('.airport-data.com'));
    if (!allowed) throw new Error('img src-not-allowed');
    return parsed;
  }

  const MAX_REDIRECTS = 3;

  async function download(src) {
    // P1-2 SSRF：上游给的 src 必须 https 且落在图片源白名单域内，禁打内网/元数据地址。
    // 重定向同样危险：fetch 默认会自动跟随到任意内网地址，所以这里手动逐跳校验，
    // 每一跳都重新过白名单，最多 3 跳。
    let parsed = parseAllowedUrl(src, undefined);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PHOTO_IMAGE_TIMEOUT_MS);
    try {
      let res;
      for (let hop = 0; ; hop += 1) {
        res = await fetch(parsed.toString(), {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'user-agent': UA_IMG,
            accept: 'image/*',
            referer: 'https://www.planespotters.net/',
          },
        });
        if (res.status < 300 || res.status >= 400) break;
        try {
          await res.body?.cancel?.();
        } catch {
          /* 丢弃重定向响应体失败不影响后续跳转 */
        }
        if (hop >= MAX_REDIRECTS) throw new Error('img too-many-redirects');
        const location = res.headers.get('location');
        if (!location) throw new Error('img bad-redirect');
        parsed = parseAllowedUrl(location, parsed);
      }
      if (!res.ok) throw new Error(`img ${res.status}`);
      // P1-2 XSS：content-type 只允许 image/*，杜绝 text/html 同源执行。
      const type = (res.headers.get('content-type') || '').split(';')[0].trim();
      if (!type.startsWith('image/')) throw new Error('img bad-type');
      // P1-2 OOM / D-2：统一走 common/http.js 的字节封顶读取器（2 MiB 上限，
      // 超限抛 RESPONSE_TOO_LARGE 并取消流），不再自写一份流式封顶循环。
      const bytes = await readResponseBytesCapped(
        res,
        2 * 1024 * 1024,
        controller.signal,
      );
      return { buf: Buffer.from(bytes), type };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async get(hex) {
      const id = String(hex || '').toLowerCase();
      if (!/^[0-9a-f]{6}$/.test(id)) return placeholder('invalid');

      const file = path.join(dir, `${id}.jpg`);
      try {
        const buf = await fsp.readFile(file);
        if (buf.length > 512) return { buf, type: 'image/jpeg', state: 'hit' };
      } catch {
        /* 未缓存 */
      }

      const seen = negative.get(id);
      if (seen && Date.now() - seen < PHOTO_NEG_TTL_MS)
        return placeholder('negative');
      // P3-5：负缓存设容量上限，长期运行不无界增长。
      if (negative.size > 2000) {
        const cutoff = Date.now() - PHOTO_NEG_TTL_MS;
        for (const [k, at] of negative) if (at < cutoff) negative.delete(k);
        if (negative.size > 2000) negative.clear();
      }

      const { promise } = coalesceProxyRequest(inFlight, id, async () => {
        try {
          const meta = await fetchJson(
            `https://api.planespotters.net/pub/photos/hex/${id}`,
          );
          const first = meta?.photos?.[0];
          const src = first?.thumbnail_large?.src || first?.src;
          if (!src) {
            negative.set(id, Date.now());
            return placeholder('none');
          }
          const img = await download(src);
          await fsp.mkdir(dir, { recursive: true });
          await pruneDiskQuota();
          const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
          try {
            await fsp.writeFile(tmp, img.buf);
            await fsp.rename(tmp, file);
          } catch (err) {
            await fsp.unlink(tmp).catch(() => {});
            throw err;
          }
          return { ...img, state: 'fresh' };
        } catch {
          negative.set(id, Date.now());
          return placeholder('unavailable');
        }
      });
      return await promise;
    },
  };
}

/**
 * Vite plugin: GET /api/photo?hex=<icao24> → image/jpeg 或 1×1 占位。
 * 与 flight-web 其他 provider 一致，dev/preview/prod 同一实现。
 */
export function photoProxy(options = {}) {
  const root =
    options.root ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const photo = createPhoto({ root });
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 60,
    globalMax: 240,
  });

  function install(server) {
    server.middlewares.use('/api/photo', async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        req.resume?.();
        res.writeHead(405, {
          'content-type': 'text/plain; charset=utf-8',
          allow: 'GET, HEAD',
          'cache-control': 'no-store',
        });
        res.end('Method Not Allowed');
        return;
      }
      if (admitSameSiteKeyless(req, res)) return;
      if (!allow(clientNetworkKey(req))) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'retry-after': '10',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'Rate limit exceeded' }),
        );
        return;
      }
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        const shot = await photo.get(url.searchParams.get('hex'));
        const headers = {
          'content-type': shot.type,
          'content-length': shot.buf.length,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
          'x-photo': shot.state,
        };
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : shot.buf);
      } catch {
        res.writeHead(200, {
          'content-type': 'image/gif',
          'content-length': PLACEHOLDER_GIF.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-photo': 'error',
        });
        res.end(req.method === 'HEAD' ? undefined : PLACEHOLDER_GIF);
      }
    });
  }

  return {
    name: 'aircraft-photo',
    configureServer: install,
    configurePreviewServer: install,
  };
}

/** 照片元数据上限：一次响应约 400 B，256 KiB 足以挡住异常大的响应。 */
const PHOTO_META_MAX_BYTES = 256 * 1024;
const AIRPORT_DATA_INFO_URL = 'https://airport-data.com/api/ac_info.json?m=';
const AIRPORT_DATA_THUMB_URL = 'https://airport-data.com/api/ac_thumb.json?m=';
/** Airport-Data 的免费 API 没有明确频率文档，最多取 3 张缩略图，避免放大上游压力。 */
const AIRPORT_DATA_MAX_PHOTOS = 3;

function normalizeRegistration(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

/** Planespotters 详情链接末段的 slug 是否以当前注册号开头。 */
function planespottersLinkMatchesRegistration(link, registration) {
  const reg = normalizeRegistration(registration).toLowerCase();
  if (!reg) return false;
  const slug = String(link || '')
    .split('/')
    .pop()
    .split('?')[0]
    .toLowerCase();
  return (
    slug.startsWith(reg) &&
    (slug.length === reg.length || slug[reg.length] === '-')
  );
}

function airportDataLinkAllowed(raw) {
  try {
    const parsed = new URL(String(raw));
    const host = parsed.hostname.toLowerCase();
    return (
      parsed.protocol === 'https:' &&
      (host === 'airport-data.com' || host.endsWith('.airport-data.com'))
    );
  } catch {
    return false;
  }
}

/**
 * Vite plugin: GET /api/photo-meta?hex=<icao24>&reg=<registration> →
 * Planespotters 照片元数据；无图或照片注册号不匹配时，用 Airport-Data 兜底
 * （服务端先按 ac_info 核验注册号，再取缩略图）。dev / preview / server.mjs 同一实现。
 *
 * 2026-11-24 起 Planespotters 强制"服务端 User-Agent 必须带联系 URL/邮箱"，
 * 浏览器 UA（含 JSONP 回调）一律 403 —— 详情卡的浏览器直连因此永久失败（实测）。
 * 本端点只带合规 UA 转发 JSON 请求；不写任何本地文件：Planespotters 图片仍
 * 由浏览器直连官方图床，Airport-Data 图片经同源 /api/airport-photo 流式转发
 * （只经过内存，不落盘）。成功结果只在内存中短存（10 min / 500 条），用于
 * 同一架机的重复选中。
 */
export function photoMetaProxy({ fetchImpl = fetch } = {}) {
  const META_TTL_MS = 10 * 60 * 1000;
  /** 上游失败短存：避免上游故障时每次选中都打一次必败请求。 */
  const META_NEG_TTL_MS = 60 * 1000;
  const META_MAX_ENTRIES = 500;
  /** @type {ReturnType<typeof createLruCache>} */
  const cache = createLruCache(META_MAX_ENTRIES);
  const inFlight = new Map();
  /** 选中一架机最多一次请求；限流只为防止脚本刷上游额度。 */
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 60,
    globalMax: 240,
  });

  async function fetchUpstreamText(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PHOTO_META_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'user-agent': UA_API, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
      return await readResponseTextCapped(
        res,
        PHOTO_META_MAX_BYTES,
        controller.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  function planespottersPayload(text, reg) {
    const payload = JSON.parse(text);
    if (!payload || typeof payload !== 'object') throw new Error('bad meta');
    const photos = Array.isArray(payload.photos) ? payload.photos : [];
    if (!reg) return { text, matched: photos.length };
    const matched = photos.filter((photo) =>
      planespottersLinkMatchesRegistration(photo?.link, reg),
    );
    return {
      text: JSON.stringify({ ...payload, photos: matched }),
      matched: matched.length,
    };
  }

  async function fetchAirportData(id, reg) {
    try {
      const info = JSON.parse(
        await fetchUpstreamText(`${AIRPORT_DATA_INFO_URL}${id}`),
      );
      if (normalizeRegistration(info?.reg) !== reg) return null;
      const thumbs = JSON.parse(
        await fetchUpstreamText(
          `${AIRPORT_DATA_THUMB_URL}${id}&r=${encodeURIComponent(reg)}&n=${AIRPORT_DATA_MAX_PHOTOS}`,
        ),
      );
      const photos = [];
      for (const item of Array.isArray(thumbs?.data) ? thumbs.data : []) {
        if (photos.length >= AIRPORT_DATA_MAX_PHOTOS) break;
        const src = item?.image;
        const link = item?.link;
        if (!airportDataImageAllowed(src) || !airportDataLinkAllowed(link))
          continue;
        // Airport-Data 图片有防盗链：浏览器直连会 onerror（实测），改由同源
        // 流式代理转发（只转发字节，不落盘），否则兜底照片在卡片里必然空白。
        const displaySrc = airportDataProxySrc(src);
        photos.push({
          id: `airport-data-${photos.length + 1}`,
          source: 'Airport-Data',
          registration: normalizeRegistration(info.reg),
          thumbnail: { src: displaySrc, size: null },
          thumbnail_large: { src: displaySrc, size: null },
          src: displaySrc,
          link,
          photographer:
            typeof item?.photographer === 'string' && item.photographer.trim()
              ? item.photographer.trim()
              : null,
        });
      }
      if (!photos.length) return null;
      return JSON.stringify({
        source: 'Airport-Data',
        registration: normalizeRegistration(info.reg),
        photos,
      });
    } catch {
      return null;
    }
  }

  async function fetchMeta(id, reg) {
    let planespottersError = null;
    let planespotters = null;
    try {
      planespotters = planespottersPayload(
        await fetchUpstreamText(
          `https://api.planespotters.net/pub/photos/hex/${id}`,
        ),
        reg,
      );
    } catch (err) {
      planespottersError = err;
    }
    if (planespotters?.matched) return planespotters.text;
    if (reg) {
      const airportData = await fetchAirportData(id, reg);
      if (airportData) return airportData;
    }
    if (planespotters) return planespotters.text;
    throw planespottersError || new Error('photo meta unavailable');
  }

  function remember(key, body) {
    // 旧的淘汰方式每次都要遍历全表并按时间排序（O(N log N)，N=500），
    // LRU 的 get 命中即刷新键序，命中率也更高。
    cache.set(key, { at: Date.now(), body });
  }

  function install(server) {
    server.middlewares.use('/api/photo-meta', async (req, res) => {
      const isHead = req.method === 'HEAD';
      if (req.method !== 'GET' && !isHead) {
        req.resume?.();
        res.writeHead(405, {
          'content-type': 'text/plain; charset=utf-8',
          allow: 'GET, HEAD',
          'cache-control': 'no-store',
        });
        res.end('Method Not Allowed');
        return;
      }
      // 同源浏览器与回环工具放行；跨站页面不得借本端点消耗上游额度。
      if (admitSameSiteKeyless(req, res)) return;
      const send = (status, body, extra = {}) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(Buffer.byteLength(body)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...extra,
        });
        res.end(isHead ? undefined : body);
      };
      const query = new URL(req.url || '/', 'http://localhost');
      const id = String(query.searchParams.get('hex') || '').toLowerCase();
      const rawReg = query.searchParams.get('reg') || '';
      const reg = normalizeRegistration(rawReg);
      if (!/^[0-9a-f]{6}$/.test(id))
        return send(400, JSON.stringify({ error: 'invalid hex' }));
      if (rawReg && !/^[A-Z0-9-]{2,16}$/.test(reg))
        return send(400, JSON.stringify({ error: 'invalid registration' }));
      if (!allow(clientNetworkKey(req))) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '10',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'Rate limit exceeded' }),
        );
        return;
      }
      const unavailable = JSON.stringify({
        error: 'photo metadata unavailable',
      });
      const cacheKey = `${id}|${reg}`;
      try {
        const hit = cache.get(cacheKey);
        if (
          hit &&
          Date.now() - hit.at < (hit.body ? META_TTL_MS : META_NEG_TTL_MS)
        ) {
          return send(hit.body ? 200 : 502, hit.body || unavailable, {
            'x-photo-meta-cache': 'HIT',
          });
        }
        const { promise } = coalesceProxyRequest(
          inFlight,
          cacheKey,
          async () => {
            try {
              const body = await fetchMeta(id, reg);
              remember(cacheKey, body);
              return { status: 200, body };
            } catch {
              remember(cacheKey, null);
              return { status: 502, body: unavailable };
            }
          },
        );
        const out = await promise;
        return send(out.status, out.body, { 'x-photo-meta-cache': 'MISS' });
      } catch {
        return send(500, unavailable, { 'x-photo-meta-cache': 'NONE' });
      }
    });
  }

  return {
    name: 'aircraft-photo-meta',
    configureServer: install,
    configurePreviewServer: install,
  };
}

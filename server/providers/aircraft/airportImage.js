/**
 * 机场照片同源代理（Wikidata / Wikipedia / Wikimedia Commons）。
 *
 * 两类请求：
 *   GET /api/airport-image?icao=ZBAA&name=Beijing%20Capital...
 *     → 解析机场照片元数据 JSON；照片只从 Wikimedia 开放授权内容取，
 *       不抓 Airport-Data 等版权不明的机场图库。
 *   GET /api/airport-image?url=<upload.wikimedia.org/...>
 *     → 同源转发图片字节，浏览器不需要直连 upload.wikimedia.org。
 *
 * 约束：
 * - 只允许 https + upload.wikimedia.org / commons.wimedia.org，逐跳校验重定向；
 * - 图片只经过内存，不写磁盘；content-type 必须 image/*，封顶 4 MiB；
 * - 元数据缓存 14 天，失败缓存 1 小时，避免机场卡反复打上游。
 */

import {
  coalesceProxyRequest,
  readCappedResponseText,
  readResponseBytesCapped,
} from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';

const LOOKUP_TIMEOUT_MS = 9_000;
const IMAGE_TIMEOUT_MS = 12_000;
const JSON_MAX_BYTES = 512 * 1024;
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const LOOKUP_CACHE_MS = 14 * 24 * 60 * 60 * 1000;
const FAILURE_CACHE_MS = 60 * 60 * 1000;
const LOOKUP_CACHE_MAX = 500;
const UA =
  'FlightWeb/0.1 (airport photo lookup; https://github.com/PanYQ136/Flightweb)';

/** Wikimedia 图片域名白名单。 */
export function wikimediaImageAllowed(raw) {
  try {
    const parsed = new URL(String(raw));
    const host = parsed.hostname.toLowerCase();
    return (
      parsed.protocol === 'https:' &&
      (host === 'upload.wikimedia.org' ||
        host === 'commons.wikimedia.org' ||
        host === 'thumb.wikimedia.org')
    );
  } catch {
    return false;
  }
}

/** 浏览器展示用同源地址。 */
export function wikimediaProxySrc(raw) {
  return `/api/airport-image?url=${encodeURIComponent(String(raw))}`;
}

/** Wikimedia 原图走 1600px 缩略图，避免 4 MiB 级原图触发代理上限。 */
function wikimediaCardImage(raw) {
  try {
    const parsed = new URL(String(raw));
    if (
      parsed.hostname === 'commons.wikimedia.org' &&
      parsed.pathname.startsWith('/wiki/Special:FilePath/')
    ) {
      parsed.searchParams.set('width', '1600');
      return parsed.toString();
    }
  } catch {
    /* 非 URL 原样返回 */
  }
  return String(raw);
}

function cleanText(value, max = 160) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanCode(value) {
  const code = String(value ?? '')
    .trim()
    .toUpperCase();
  return /^[A-Z0-9]{3,4}$/.test(code) ? code : '';
}

async function fetchJson(fetchImpl, url, signal) {
  const res = await fetchImpl(url, {
    signal,
    redirect: 'follow',
    headers: {
      'user-agent': UA,
      accept: 'application/json',
    },
  });
  if (!res.ok) throw new Error(`JSON HTTP ${res.status}`);
  const { tooLarge, text } = await readCappedResponseText(
    res,
    JSON_MAX_BYTES,
    signal,
  );
  if (tooLarge) throw new Error('JSON too large');
  return JSON.parse(text);
}

function wikipediaPageImage(page) {
  const thumbnail = page?.thumbnail?.source;
  if (typeof thumbnail !== 'string') return null;
  try {
    const parsed = new URL(thumbnail);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname !== 'upload.wikimedia.org') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function firstImagePage(pages) {
  const list = Object.values(pages || {}).filter(Boolean);
  for (const page of list) {
    const title = cleanText(page.title, 220);
    if (!/airport|airfield|aerodrome|terminal|icao/i.test(title)) continue;
    const image = wikipediaPageImage(page);
    if (image) return { image, title, pageImage: page.pageimage || null };
  }
  return null;
}

export async function wikipediaLookup(fetchImpl, { name }, signal) {
  if (!name) return null;
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    origin: '*',
    prop: 'pageimages|pageprops',
    piprop: 'thumbnail|original|name',
    pithumbsize: '1000',
    redirects: '1',
    titles: name,
  });
  const data = await fetchJson(
    fetchImpl,
    `https://en.wikipedia.org/w/api.php?${params.toString()}`,
    signal,
  );
  return firstImagePage(data?.query?.pages);
}

async function commonsCategoryPhotos(fetchImpl, category, signal, limit = 8) {
  if (!category) return [];
  const title = category.startsWith('Category:')
    ? category
    : `Category:${category}`;
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    origin: '*',
    generator: 'categorymembers',
    gcmtitle: title,
    gcmtype: 'file',
    gcmlimit: String(limit),
    prop: 'imageinfo',
    iiprop: 'url|extmetadata',
    iiurlwidth: '1600',
  });
  const data = await fetchJson(
    fetchImpl,
    `https://commons.wikimedia.org/w/api.php?${params.toString()}`,
    signal,
  );
  const pages = Object.values(data?.query?.pages || {}).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const page of pages) {
    const info = page?.imageinfo?.[0];
    const raw = info?.thumburl || info?.url;
    if (!raw || !wikimediaImageAllowed(raw)) continue;
    const fileTitle = String(page?.title || '');
    if (!/\.(jpe?g|png|webp)$/i.test(fileTitle)) continue;
    if (
      /(\bmap\b|diagram|schematic|logo|flag|seal|chart|plan\b|route|arrival|departure)/i.test(
        fileTitle,
      )
    ) {
      continue;
    }
    const fileKey = fileTitle
      .replace(/^File:/i, '')
      .replace(/_/g, ' ')
      .toLowerCase();
    if (seen.has(fileKey)) continue;
    seen.add(fileKey);
    const image = wikimediaCardImage(raw);
    const src = wikimediaProxySrc(image);
    const meta = info?.extmetadata || {};
    out.push({
      src,
      credit: {
        author: cleanText(meta.Artist?.value, 100) || null,
        license: cleanText(meta.LicenseShortName?.value, 60) || null,
        licenseUrl: cleanText(meta.LicenseUrl?.value, 300) || null,
        pageUrl: cleanText(info?.descriptionurl, 500) || null,
      },
    });
  }
  return out;
}

async function commonsCredit(fetchImpl, pageImage, signal) {
  if (!pageImage) return null;
  try {
    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      origin: '*',
      titles: pageImage.startsWith('File:') ? pageImage : `File:${pageImage}`,
      prop: 'imageinfo',
      iiprop: 'url|extmetadata',
      iiurlwidth: '1000',
    });
    const data = await fetchJson(
      fetchImpl,
      `https://commons.wikimedia.org/w/api.php?${params.toString()}`,
      signal,
    );
    const page = Object.values(data?.query?.pages || {})[0];
    const info = page?.imageinfo?.[0];
    const meta = info?.extmetadata || {};
    return {
      author: cleanText(meta.Artist?.value, 100) || null,
      license: cleanText(meta.LicenseShortName?.value, 60) || null,
      licenseUrl: cleanText(meta.LicenseUrl?.value, 300) || null,
      pageUrl:
        cleanText(info?.descriptionurl, 500) ||
        (pageImage
          ? `https://commons.wikimedia.org/wiki/${encodeURIComponent(pageImage)}`
          : null),
      imageUrl:
        typeof info?.thumburl === 'string'
          ? info.thumburl
          : typeof info?.url === 'string'
            ? info.url
            : null,
    };
  } catch {
    return null;
  }
}

export async function wikidataLookup(fetchImpl, icao, signal) {
  const query = `
SELECT ?image ?category WHERE {
  ?item wdt:P239 "${icao}".
  OPTIONAL { ?item wdt:P18 ?image. }
  OPTIONAL { ?item wdt:P373 ?category. }
} LIMIT 10`;
  const url = `https://query.wikidata.org/sparql?${new URLSearchParams({
    query,
    format: 'json',
  }).toString()}`;
  const data = await fetchJson(fetchImpl, url, signal);
  const rows = Array.isArray(data?.results?.bindings)
    ? data.results.bindings
    : [];
  const imageRow = rows.find((row) => row?.image?.value);
  const categoryRow = rows.find((row) => row?.category?.value);
  if (!imageRow && !categoryRow) return null;

  let image = null;
  let pageImage = null;
  if (imageRow) {
    try {
      const parsed = new URL(imageRow.image.value);
      parsed.protocol = 'https:';
      image = parsed.toString();
      if (!wikimediaImageAllowed(image)) image = null;
      pageImage =
        decodeURIComponent(parsed.pathname.split('/').pop() || '') || null;
    } catch {
      image = null;
      pageImage = null;
    }
  }
  const category = cleanText(categoryRow?.category?.value, 220) || null;
  if (!image && !category) return null;
  return {
    image,
    title: image ? 'Wikidata P18' : 'Wikidata Commons category',
    pageImage,
    category,
  };
}

export async function resolveAirportImage(fetchImpl, icao, name, signal) {
  let hit = null;
  let upstreamFailed = false;
  try {
    hit = await wikidataLookup(fetchImpl, icao, signal);
  } catch {
    upstreamFailed = true;
    hit = null;
  }
  if (!hit) {
    try {
      hit = await wikipediaLookup(fetchImpl, { name }, signal);
    } catch {
      upstreamFailed = true;
      hit = null;
    }
  }
  if (!hit && upstreamFailed) throw new Error('airport-image upstream failed');
  if (!hit) return { ok: false, reason: 'no-photo' };

  const photos = [];
  const seen = new Set();
  const photoKey = (photo) =>
    String(photo?.credit?.pageUrl || photo?.src || '').toLowerCase();
  if (hit.image) {
    const credit = await commonsCredit(fetchImpl, hit.pageImage, signal);
    const image =
      credit?.imageUrl && wikimediaImageAllowed(credit.imageUrl)
        ? credit.imageUrl
        : wikimediaCardImage(hit.image);
    photos.push({
      src: wikimediaProxySrc(image),
      credit: credit
        ? {
            author: credit.author,
            license: credit.license,
            licenseUrl: credit.licenseUrl,
            pageUrl: credit.pageUrl,
          }
        : null,
    });
    seen.add(photoKey(photos[0]));
  }
  if (hit.category) {
    try {
      const extra = await commonsCategoryPhotos(
        fetchImpl,
        hit.category,
        signal,
      );
      for (const photo of extra) {
        const key = photoKey(photo);
        if (seen.has(key)) continue;
        seen.add(key);
        photos.push(photo);
      }
    } catch {
      /* 分类图库失败不影响主图 */
    }
  }
  if (!photos.length) return { ok: false, reason: 'no-photo' };

  return {
    ok: true,
    src: photos[0].src,
    source: 'wikimedia',
    title: hit.title || null,
    credit: photos[0].credit || null,
    photos: photos.slice(0, 8),
  };
}

/** 机场照片代理。 */
export function airportImageProxy({ fetchImpl = globalThis.fetch } = {}) {
  /** @type {Map<string,{at:number,ttl:number,body:object}>} */
  const cache = new Map();
  const inflight = new Map();
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 60,
    globalMax: 240,
  });

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at >= hit.ttl) {
      cache.delete(key);
      return null;
    }
    // 命中后移到 Map 尾部，维持 O(1) LRU。
    cache.delete(key);
    cache.set(key, hit);
    return hit.body;
  }

  function cachePut(key, body, ttl) {
    cache.delete(key);
    cache.set(key, { at: Date.now(), ttl, body });
    if (cache.size > LOOKUP_CACHE_MAX) {
      cache.delete(cache.keys().next().value);
    }
  }

  function sendJson(res, status, payload, cacheControl, extraHeaders = {}) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  async function download(src) {
    let parsed = new URL(src);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
    try {
      let res;
      for (let hop = 0; ; hop += 1) {
        res = await fetchImpl(parsed.toString(), {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'user-agent': UA,
            accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            referer: 'https://commons.wikimedia.org/',
          },
        });
        if (res.status < 300 || res.status >= 400) break;
        try {
          await res.body?.cancel?.();
        } catch {
          /* 丢弃重定向响应体失败不影响后续跳转 */
        }
        if (hop >= MAX_REDIRECTS) throw new Error('image too-many-redirects');
        const location = res.headers.get('location');
        if (!location) throw new Error('image bad-redirect');
        const next = new URL(location, parsed);
        if (!wikimediaImageAllowed(next.toString())) {
          throw new Error('image redirect-not-allowed');
        }
        parsed = next;
      }
      if (!res.ok) throw new Error(`image HTTP ${res.status}`);
      const type = (res.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!type.startsWith('image/')) throw new Error('image bad-type');
      const bytes = await readResponseBytesCapped(
        res,
        IMAGE_MAX_BYTES,
        controller.signal,
      );
      return { buf: Buffer.from(bytes), type };
    } finally {
      clearTimeout(timer);
    }
  }

  function install(server) {
    server.middlewares.use('/api/airport-image', async (req, res) => {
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
        sendJson(res, 429, { ok: false, reason: 'rate-limit' }, 'no-store', {
          'retry-after': '10',
        });
        return;
      }

      const requestUrl = new URL(req.url || '/', 'http://localhost');
      const rawUrl = requestUrl.searchParams.get('url') || '';
      if (rawUrl) {
        try {
          if (!wikimediaImageAllowed(rawUrl)) throw new Error('not-allowed');
          const { promise: imagePromise } = coalesceProxyRequest(
            inflight,
            `url:${rawUrl}`,
            () => download(rawUrl),
          );
          const image = await imagePromise;
          res.writeHead(200, {
            'content-type': image.type,
            'content-length': image.buf.length,
            'cache-control': 'public, max-age=604800, immutable',
            'x-content-type-options': 'nosniff',
            'content-disposition': 'inline',
          });
          res.end(req.method === 'HEAD' ? undefined : image.buf);
        } catch {
          res.writeHead(404, {
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end();
        }
        return;
      }

      const icao = cleanCode(requestUrl.searchParams.get('icao'));
      if (!icao) {
        sendJson(res, 400, { ok: false, reason: 'bad-icao' }, 'no-store');
        return;
      }
      const name = cleanText(requestUrl.searchParams.get('name'), 140);
      const key = `${icao}|${name}`;
      const cached = cacheGet(key);
      if (cached) {
        sendJson(
          res,
          cached.ok ? 200 : 404,
          cached,
          cached.ok ? 'private, max-age=86400' : 'private, max-age=3600',
        );
        return;
      }

      const controller = new AbortController();
      try {
        const { promise: lookupPromise } = coalesceProxyRequest(
          inflight,
          `icao:${key}`,
          async () => {
            const timer = setTimeout(
              () => controller.abort(),
              LOOKUP_TIMEOUT_MS,
            );
            try {
              const body = await resolveAirportImage(
                fetchImpl,
                icao,
                name,
                controller.signal,
              );
              cachePut(key, body, body.ok ? LOOKUP_CACHE_MS : FAILURE_CACHE_MS);
              return body;
            } finally {
              clearTimeout(timer);
            }
          },
        );
        const body = await lookupPromise;
        sendJson(
          res,
          body.ok ? 200 : 404,
          body,
          body.ok ? 'private, max-age=86400' : 'private, max-age=3600',
        );
      } catch {
        const body = { ok: false, reason: 'upstream-error' };
        sendJson(res, 502, body, 'no-store');
      }
    });
  }

  return {
    name: 'airport-image',
    configureServer: install,
    configurePreviewServer: install,
  };
}

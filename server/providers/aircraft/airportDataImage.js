/**
 * Airport-Data 热链保护兜底：同源流式图片代理。
 *
 * 背景：Airport-Data 的 ac_thumb.json 返回 `airport-data.com/images/...`，
 * 浏览器直接加载会被防盗链拒绝（实测 Image onerror，Node 端 200 可下载）；
 * Planespotters 仍由浏览器直连官方图床，本端点只处理 Airport-Data。
 *
 * 约束：
 * - 只允许 https + airport-data.com 域（含子域），手动校验每一跳重定向，防 SSRF；
 * - 只在内存中转发本次响应，不写磁盘、不做服务端缓存；
 * - content-type 只允许 image/*，并封顶 2 MiB，避免同源 XSS / OOM。
 */

import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import {
  coalesceProxyRequest,
  readResponseBytesCapped,
} from '../common/http.js';
import { PHOTO_IMAGE_TIMEOUT_MS } from '../common/timeouts.js';

const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const UA_IMG =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/** Airport-Data 图片域名白名单。 */
export function airportDataImageAllowed(raw) {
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

/** 客户端展示用地址：同源代理，避免 Airport-Data 防盗链。 */
export function airportDataProxySrc(raw) {
  return `/api/airport-photo?url=${encodeURIComponent(String(raw))}`;
}

/**
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export function airportDataPhotoProxy({ fetchImpl = fetch } = {}) {
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 120,
    globalMax: 480,
  });
  const inFlight = new Map();

  async function download(src) {
    let parsed = new URL(src);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PHOTO_IMAGE_TIMEOUT_MS);
    try {
      let res;
      for (let hop = 0; ; hop += 1) {
        res = await fetchImpl(parsed.toString(), {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'user-agent': UA_IMG,
            accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            referer: 'https://airport-data.com/',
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
        if (!airportDataImageAllowed(next.toString()))
          throw new Error('image redirect-not-allowed');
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
    server.middlewares.use('/api/airport-photo', async (req, res) => {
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
        const requestUrl = new URL(req.url || '/', 'http://localhost');
        const raw = requestUrl.searchParams.get('url') || '';
        if (!airportDataImageAllowed(raw)) throw new Error('image not-allowed');
        const { promise } = coalesceProxyRequest(inFlight, raw, () =>
          download(raw),
        );
        const image = await promise;
        res.writeHead(200, {
          'content-type': image.type,
          'content-length': image.buf.length,
          'cache-control': 'private, max-age=600',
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
    });
  }

  return {
    name: 'airport-data-photo',
    configureServer: install,
    configurePreviewServer: install,
  };
}

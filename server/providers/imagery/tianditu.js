/**
 * 天地图 WMTS 同源代理。
 *
 * 直连 `t*.tianditu.gov.cn` 时，服务端 WAF 会拒绝浏览器 UA（HTTP 403），而
 * 普通 Node UA 正常；同时浏览器 KEY 不应打进前端包。这里让页面只请求同源
 * `/api/imagery/tianditu/<layer>/<tileMatrix>/<row>/<col>.jpg`，由服务端带
 * `tk` 转发，并缓存瓦片与隐藏密钥。
 *
 * 只代理天地图 `img_c`/`cia_c` 的固定瓦片，不能当任意 URL 代理使用：
 * 路径严格限制 `img|cia`，TileMatrix 1..18，Row/Col 按 c 矩阵集范围校验。
 *
 * 上游按 key 限流（实测响应体 `{"code":302010,"msg":"该tk已限流"}`，HTTP 429）
 * 时的处理策略见下方「节流与并发控制」一节。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readResponseBytesCapped } from '../common/http.js';
import { createLruCache } from '../common/lru.js';
import { admitCostBearing } from '../common/same-site.js';
import { IMAGERY_TILE_TIMEOUT_MS } from '../common/timeouts.js';

const TIANDITU_BASE = 'https://t{s}.tianditu.gov.cn';
const LAYERS = {
  img: { path: 'img_c', wmts: 'img' },
  cia: { path: 'cia_c', wmts: 'cia' },
};
const MAX_TILE_MATRIX = 18;
const CACHE_MAX = 600;
const cache = createLruCache(CACHE_MAX);

function readLocalKey() {
  const fromEnv = String(
    process.env.TIANDITU_KEY || process.env.VITE_TIANDITU_KEY || '',
  ).trim();
  if (fromEnv) return fromEnv;
  try {
    const file = fileURLToPath(new URL('../../../.env.local', import.meta.url));
    if (!existsSync(file)) return '';
    const text = readFileSync(file, 'utf8');
    const line = text
      .split(/\r?\n/)
      .find((entry) => /^\s*(TIANDITU_KEY|VITE_TIANDITU_KEY)\s*=/.test(entry));
    if (!line) return '';
    const value = line.split('=').slice(1).join('=').trim();
    return value.replace(/^['"]|['"]$/g, '').trim();
  } catch {
    return '';
  }
}

export function parseTiandituTile(pathname) {
  const match = /^\/(img|cia)\/(\d+)\/(\d+)\/(\d+)\.jpe?g$/.exec(pathname);
  if (!match) return null;
  const layer = match[1];
  const matrix = Number(match[2]);
  const row = Number(match[3]);
  const col = Number(match[4]);
  if (!Number.isInteger(matrix) || matrix < 1 || matrix > MAX_TILE_MATRIX) {
    return null;
  }
  // c 矩阵集：TileMatrix=m 时宽 2^m、高 2^(m-1)，Row/Col 从左上角起。
  const columns = 2 ** matrix;
  const rows = 2 ** (matrix - 1);
  if (
    !Number.isInteger(row) ||
    !Number.isInteger(col) ||
    row < 0 ||
    row >= rows ||
    col < 0 ||
    col >= columns
  ) {
    return null;
  }
  return { layer, matrix, row, col };
}

function remember(key, value) {
  cache.set(key, value);
}

/* ── 节流与并发控制 ──────────────────────────────────────────────────────
 *
 * 触发这件事的原因：上游按 tk 限流返回 429，而原实现把「任何非 200」一律转成
 * 502 且不缓存、不读 Retry-After、不退避。浏览器/Cesium 于是对每张失败瓦片
 * 不断重试，每一次重试都再打上游 —— 一次限流被自己拉长成持续的 429 风暴。
 *
 * 三层处理：
 *   1. 冷却闸门：收到 429 后按 Retry-After（缺省 60 s，上限 15 min）整段冷却，
 *      冷却期内一律不再打上游，直接回 429 + Retry-After，让浏览器自己退避。
 *   2. 并发上限：同时在途的上游请求最多 6 个。冷缓存时 Cesium 会一次抛出几百
 *      张瓦片，这正是把 tk 打进限流的行为本身。
 *   3. 同瓦片单飞：同一 key 的并发请求共享一趟上游请求。Cesium 经常对同一张
 *      瓦片发两次请求，去重后上游只挨一次。
 */
const MAX_UPSTREAM_CONCURRENCY = 6;
const THROTTLE_DEFAULT_MS = 60_000;
const THROTTLE_MAX_MS = 15 * 60_000;

/** @type {Map<string, Promise<{ok: boolean, status: number, retryAfterSec: number}>>} */
const inflight = new Map();

/**
 * 并发闸门 + 429 冷却，抽成工厂是为了能被单测直接驱动：这类代码靠肉眼读
 * 不可靠（本次第一版信号量就把槽位交接写错了）。
 */
export function createUpstreamLimiter({
  max = MAX_UPSTREAM_CONCURRENCY,
  defaultMs = THROTTLE_DEFAULT_MS,
  maxMs = THROTTLE_MAX_MS,
  now = () => Date.now(),
} = {}) {
  let active = 0;
  const waiters = [];
  let throttledUntil = 0;

  function clamp(ms) {
    // 缺省值同样要过上限：否则 defaultMs 配得比 maxMs 大时，非法 Retry-After
    // 反而能绕过封顶。
    const raw = !Number.isFinite(ms) || ms <= 0 ? defaultMs : ms;
    return Math.min(raw, maxMs);
  }

  function makeRelease() {
    let done = false;
    return () => {
      if (done) return; // 幂等：异常路径重复释放不会把计数打成负数
      done = true;
      active -= 1;
      pump();
    };
  }

  function pump() {
    while (active < max && waiters.length > 0) {
      active += 1;
      waiters.shift()(makeRelease());
    }
  }

  return {
    /** @returns {Promise<() => void>} resolve 后拿到幂等释放函数 */
    acquire() {
      if (active < max) {
        active += 1;
        return Promise.resolve(makeRelease());
      }
      return new Promise((resolve) => {
        waiters.push(resolve);
        pump();
      });
    },
    /** 冷却剩余毫秒；>0 表示此刻不该再打上游。无冷却时返回 0 而不是负数。 */
    remainingThrottleMs() {
      return Math.max(0, throttledUntil - now());
    },
    /** 进入/延长冷却，返回要告诉客户端的 Retry-After 秒数。 */
    throttleFor(ms) {
      throttledUntil = Math.max(throttledUntil, now() + clamp(ms));
      return Math.max(1, Math.ceil(Math.max(0, throttledUntil - now()) / 1000));
    },
    /** 上游 Retry-After 支持秒数与 HTTP-date 两种形式，都没有就用缺省冷却。 */
    retryAfterMsOf(response) {
      const raw = String(response.headers?.get?.('retry-after') || '').trim();
      if (!raw) return defaultMs;
      const secs = Number(raw);
      if (Number.isFinite(secs) && secs >= 0) return clamp(secs * 1000);
      const dateMs = Date.parse(raw);
      if (Number.isFinite(dateMs)) return clamp(dateMs - now());
      return defaultMs;
    },
    get active() {
      return active;
    },
    get queued() {
      return waiters.length;
    },
    get max() {
      return max;
    },
  };
}

const limiter = createUpstreamLimiter();

function sendThrottled(res, req, retryAfterSec) {
  res.writeHead(429, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Retry-After': String(Math.max(1, Math.ceil(retryAfterSec))),
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') res.end();
  else res.end('tianditu key throttled');
}

function sendTile(res, req, buf) {
  res.writeHead(200, {
    // 固定成 image/jpeg 并加 nosniff：瓦片类型由本代理说了算，浏览器不会把
    // 上游的响应头当成可嗅探的脚本类型。
    'Content-Type': 'image/jpeg',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': buf.length,
    'Cache-Control': 'public, max-age=86400',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(buf);
}

export function tiandituImageryProxy() {
  const install = (server) => {
    server.middlewares.use('/api/imagery/tianditu', async (req, res) => {
      if (admitCostBearing(req, res)) return;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      const tile = parseTiandituTile((req.url || '').split('?')[0]);
      if (!tile) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : 'bad tile');
        return;
      }
      const key = `${tile.layer}/${tile.matrix}/${tile.row}/${tile.col}`;
      const hit = cache.get(key);
      if (hit) {
        res.writeHead(200, {
          // 固定成 image/jpeg 并加 nosniff：瓦片类型由本代理说了算，浏览器
          // 不会把上游的响应头当成可嗅探的脚本类型。
          'Content-Type': 'image/jpeg',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': hit.buf.length,
          'Cache-Control': 'public, max-age=86400',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(hit.buf);
        return;
      }
      const tk = readLocalKey();
      if (!tk) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : 'tianditu key missing');
        return;
      }

      // 冷却闸门排在一切上游请求之前：限流期间连一次探测都不发，否则重试本身
      // 就是持续触发 429 的原因。
      const cooldownMs = limiter.remainingThrottleMs();
      if (cooldownMs > 0) {
        sendThrottled(res, req, cooldownMs / 1000);
        return;
      }

      // 同瓦片单飞：Cesium 常对同一张瓦片并发发两次，去重后上游只挨一次。
      let task = inflight.get(key);
      if (!task) {
        task = fetchUpstreamTile(key, tile, tk);
        inflight.set(key, task);
        const settle = () => {
          if (inflight.get(key) === task) inflight.delete(key);
        };
        task.then(settle, settle);
      }
      const taskOutcome = await task.catch((error) => ({
        ok: false,
        status: error?.name === 'TimeoutError' ? 504 : 502,
        detail: 'upstream body read failed',
        retryAfterSec: 0,
      }));
      const outcome = taskOutcome;
      if (outcome.ok) {
        const filled = cache.get(key);
        if (filled) {
          sendTile(res, req, filled.buf);
          return;
        }
        // leader 报成功但缓存里没有：不该发生，按失败处理而不是回一个
        // 带 text/plain 的 200。
        res.writeHead(502, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : 'tile missing after upstream success',
        );
        return;
      }
      if (outcome.status === 429) {
        sendThrottled(res, req, outcome.retryAfterSec);
        return;
      }
      res.writeHead(outcome.status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : outcome.detail);
    });
  };
  return {
    name: 'tianditu-imagery-proxy',
    configureServer: install,
    configurePreviewServer: install,
  };
}

/**
 * 取一张瓦片并写入缓存。返回要回给浏览器的最终状态，调用方不再自己判断
 * 上游分支——429 的冷却时间也在这里一并算出。
 */
async function fetchUpstreamTile(key, tile, tk) {
  const release = await limiter.acquire();
  try {
    const meta = LAYERS[tile.layer];
    const host = String((tile.matrix + tile.row + tile.col) % 8);
    const upstream = new URL(
      `${TIANDITU_BASE.replace('{s}', host)}/${meta.path}/wmts`,
    );
    upstream.searchParams.set('SERVICE', 'WMTS');
    upstream.searchParams.set('REQUEST', 'GetTile');
    upstream.searchParams.set('VERSION', '1.0.0');
    upstream.searchParams.set('LAYER', meta.wmts);
    upstream.searchParams.set('STYLE', 'default');
    upstream.searchParams.set('TILEMATRIXSET', 'c');
    upstream.searchParams.set('FORMAT', 'tiles');
    upstream.searchParams.set('TILEMATRIX', String(tile.matrix));
    upstream.searchParams.set('TILEROW', String(tile.row));
    upstream.searchParams.set('TILECOL', String(tile.col));
    upstream.searchParams.set('tk', tk);

    // 冷却是共享状态：排队等待期间前面的请求可能已经把 tk 打进限流，
    // 拿到槽位后必须再看一次，否则会把冷却期当成没发生。
    const cooldownMs = limiter.remainingThrottleMs();
    if (cooldownMs > 0)
      return {
        ok: false,
        status: 429,
        retryAfterSec: Math.ceil(cooldownMs / 1000),
      };

    let response;
    try {
      response = await fetch(upstream, {
        signal: AbortSignal.timeout(IMAGERY_TILE_TIMEOUT_MS),
        headers: { 'User-Agent': 'LiveFlights/1.0' },
      });
    } catch (error) {
      console.warn(
        '[tianditu] upstream request failed',
        error?.name,
        error?.message,
        error?.cause?.code,
      );
      return { ok: false, status: 504, detail: 'upstream timeout' };
    }

    if (response.status === 429) {
      const retryAfterSec = limiter.throttleFor(
        limiter.retryAfterMsOf(response),
      );
      console.warn(
        '[tianditu] key throttled; backing off',
        retryAfterSec,
        's (upstream 429 on',
        upstream.host,
        `${tile.layer}/${tile.matrix}/${tile.row}/${tile.col})`,
      );
      return { ok: false, status: 429, retryAfterSec };
    }

    if (!response.ok) {
      console.warn(
        '[tianditu] upstream status',
        response.status,
        upstream.host,
        tile.layer,
        tile.matrix,
        tile.row,
        tile.col,
      );
      return {
        ok: false,
        status: 502,
        detail: `upstream ${response.status}`,
        retryAfterSec: 0,
      };
    }

    // 上游不是图片（例如错误页 HTML）就拒绝转发：否则瓦片槽位会拿到一段
    // HTML，被当作脚本/文档渲染。
    const upstreamType = String(
      response.headers.get('content-type') || '',
    ).toLowerCase();
    if (!upstreamType.startsWith('image/')) {
      return {
        ok: false,
        status: 502,
        detail: 'upstream content-type not image',
        retryAfterSec: 0,
      };
    }

    // 瓦片缓冲加字节上限：上游异常时不会把整个响应体读进内存。
    let buf;
    try {
      buf = Buffer.from(
        await readResponseBytesCapped(response, 2 * 1024 * 1024),
      );
    } catch (error) {
      if (error?.code === 'RESPONSE_TOO_LARGE') {
        // 超过 2 MiB 的“瓦片”：拒绝转发，不占用内存也不进缓存。
        return {
          ok: false,
          status: 502,
          detail: 'upstream response too large',
          retryAfterSec: 0,
        };
      }
      console.warn(
        '[tianditu] upstream body read failed',
        error?.name,
        error?.message,
      );
      return {
        ok: false,
        status: error?.name === 'TimeoutError' ? 504 : 502,
        detail: 'upstream body read failed',
        retryAfterSec: 0,
      };
    }
    remember(key, { buf });
    return { ok: true, status: 200, retryAfterSec: 0 };
  } finally {
    release();
  }
}

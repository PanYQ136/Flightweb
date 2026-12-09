/**
 * 代码审查整改（server 侧批次）针对性单测：
 *  - B-2：/api/flights/track/local 限流（缓存命中不扣额度）+ python3 并发信号量。
 *  - C-8：OpenSky 响应缓存 LRU（视图键与 global 键不再互踢）。
 *  - A-8：socket.io subscribe 载荷显式校验/回执，且按源真正生效。
 *  - D-2/D-3/E-6：封顶读取统一、adsb.fi URL 复用、超时常量集中化（数值钉住）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { io as ioClient } from 'socket.io-client';
import { trackHistoryProxy } from '../server/providers/aircraft/history.js';
import {
  createOpenSkyViewCache,
  OPENSKY_CACHE_MAX_VIEWS,
  openSkyProxy,
} from '../server/providers/aircraft/opensky.js';
import { adsbFiPointUrl } from '../server/providers/aircraft/adsbfi.js';
import { attachRealtime, normalizeSubscribeSrc } from '../server/realtime.js';
import { readCappedResponseText } from '../server/providers/common/http.js';
import { cacheControlFor } from '../server/cache-policy.mjs';
import {
  ADSBFI_TIMEOUT_MS,
  ADSBLOL_MIL_TIMEOUT_MS,
  ADSBLOL_POINT_TIMEOUT_MS,
  ADSBDB_TIMEOUT_MS,
  HISTORY_QUERY_TIMEOUT_MS,
  IMAGERY_TILE_TIMEOUT_MS,
  METAR_TIMEOUT_MS,
  OPEN_METEO_TIMEOUT_MS,
  OPENSKY_SNAPSHOT_TIMEOUT_MS,
  OPENSKY_TIMEOUT_COOLDOWN_MS,
  OPENSKY_TOKEN_TIMEOUT_MS,
  OPENSKY_TRACK_TIMEOUT_MS,
  PHOTO_IMAGE_TIMEOUT_MS,
  PHOTO_JSON_TIMEOUT_MS,
  PHOTO_META_TIMEOUT_MS,
} from '../server/providers/common/timeouts.js';

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    get statusCode() {
      return this.status;
    },
    set statusCode(value) {
      this.status = value;
    },
    writeHead(status, headers = {}) {
      this.status = status;
      for (const [k, v] of Object.entries(headers)) {
        this.headers[String(k).toLowerCase()] = String(v);
      }
    },
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value);
    },
    end(body) {
      this.body = body ?? null;
    },
  };
}

const loopbackReq = (url, headers = {}) => ({
  method: 'GET',
  url,
  headers: { host: '127.0.0.1:4300', ...headers },
  socket: { remoteAddress: '127.0.0.1' },
  resume() {},
});

function captureHandler(plugin, route) {
  let handler = null;
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        if (path === route) handler = fn;
      },
    },
  });
  assert.ok(handler, `应挂载 ${route}`);
  return handler;
}

/* ---------------- B-2：本地历史库限流 + 并发信号量 ---------------- */

test('B-2 并发信号量：同时最多 2 个 python3 子进程，第 3 个 429 + Retry-After', async () => {
  const pending = [];
  const execImpl = () =>
    new Promise((resolve) => {
      pending.push(resolve);
    });
  const handler = captureHandler(
    trackHistoryProxy({
      // 存在的文件即可通过 existsSync；子进程被注入，不会真的 fork。
      dbPath: fileURLToPath(import.meta.url),
      execImpl,
      maxConcurrent: 2,
    }),
    '/api/flights/track/local',
  );
  const invoke = (hex) => {
    const res = fakeRes();
    const done = Promise.resolve(
      handler(loopbackReq(`/?icao24=${hex}`), res),
    ).then(() => res);
    return { res, done };
  };
  const a = invoke('aaaaaa');
  const b = invoke('bbbbbb');
  // 让前两个请求进入 await execImpl（running=2）。
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.length, 2);
  const c = invoke('cccccc');
  const cRes = await c.done;
  assert.equal(cRes.status, 429);
  assert.equal(cRes.headers['retry-after'], '2');
  assert.match(String(cRes.body), /concurrent/i);
  assert.equal(pending.length, 2, '超限请求不得再 fork 子进程');
  // 释放两个在跑的子进程后，额度恢复。
  for (const resolve of pending.splice(0)) {
    resolve({ stdout: JSON.stringify({ icao24: 'x', path: [], count: 0 }) });
  }
  assert.equal((await a.done).status, 200);
  assert.equal((await b.done).status, 200);
  const d = invoke('dddddd');
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.length, 1);
  pending[0]({ stdout: JSON.stringify({ icao24: 'x', path: [], count: 0 }) });
  assert.equal((await d.done).status, 200);
});

test('B-2 限流：缓存未命中才计桶；命中不扣额度；超限 429 + Retry-After', async () => {
  let calls = 0;
  const execImpl = async () => {
    calls += 1;
    return { stdout: JSON.stringify({ icao24: 'x', path: [], count: 0 }) };
  };
  const handler = captureHandler(
    trackHistoryProxy({
      dbPath: fileURLToPath(import.meta.url),
      execImpl,
      ratePerMin: 2,
    }),
    '/api/flights/track/local',
  );
  const invoke = async (hex) => {
    const res = fakeRes();
    await handler(loopbackReq(`/?icao24=${hex}`), res);
    return res;
  };
  const first = await invoke('aaaaaa');
  assert.equal(first.status, 200);
  assert.equal(first.headers['x-history-cache'], 'MISS');
  const hit = await invoke('aaaaaa');
  assert.equal(hit.status, 200);
  assert.equal(hit.headers['x-history-cache'], 'HIT');
  assert.equal(calls, 1, '缓存命中不得再 fork 子进程');
  const second = await invoke('bbbbbb');
  assert.equal(second.status, 200, '第 2 个未命中仍在额度内');
  const blocked = await invoke('cccccc');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers['retry-after'], '10');
  assert.equal(calls, 2, '超限请求不得触达子进程');
  const hitAgain = await invoke('aaaaaa');
  assert.equal(hitAgain.status, 200, '限流后缓存命中仍须放行（不扣额度）');
  assert.equal(hitAgain.headers['x-history-cache'], 'HIT');
});

test('B-2 同站门禁：跨站页面 403，且不 fork 子进程', async () => {
  let calls = 0;
  const handler = captureHandler(
    trackHistoryProxy({
      dbPath: fileURLToPath(import.meta.url),
      execImpl: async () => {
        calls += 1;
        return { stdout: '{}' };
      },
    }),
    '/api/flights/track/local',
  );
  const res = fakeRes();
  await handler(
    loopbackReq('/?icao24=aaaaaa', {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    }),
    res,
  );
  assert.equal(res.status, 403);
  assert.equal(calls, 0);
});

/* ---------------- C-8：OpenSky 响应缓存 LRU ---------------- */

test('C-8 LRU：容量淘汰按插入序，命中刷新最近使用位', () => {
  const cache = createOpenSkyViewCache(4);
  const entry = (body) => ({
    body,
    status: 200,
    at: Date.now(),
    meta: null,
    sourceEpochMs: null,
  });
  for (const key of ['k1', 'k2', 'k3', 'k4']) cache.put(key, entry(key));
  assert.equal(cache.size, 4);
  // k1 命中 → 最近使用；再插入 k5 应淘汰最旧的 k2，而不是 k1。
  assert.equal(cache.get('k1').body, 'k1');
  cache.put('k5', entry('k5'));
  assert.equal(cache.size, 4);
  assert.equal(cache.has('k2'), false);
  assert.equal(cache.has('k1'), true);
  assert.equal(cache.has('k5'), true);
  // 同键重写不增容量。
  cache.put('k5', entry('k5b'));
  assert.equal(cache.size, 4);
  assert.equal(cache.get('k5').body, 'k5b');
  assert.ok(OPENSKY_CACHE_MAX_VIEWS >= 4 && OPENSKY_CACHE_MAX_VIEWS <= 8);
});

test('C-8 集成：浏览器 bbox 键与 realtime global 键不再互踢', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () =>
        JSON.stringify({ time: Date.now() / 1000, states: [[], []] }),
    };
  };
  try {
    const handler = captureHandler(openSkyProxy(), '/api/flights');
    const invoke = async (url) => {
      const res = fakeRes();
      await handler(loopbackReq(url), res, () => {
        throw new Error('next');
      });
      return res;
    };
    const viewA = await invoke('/?lat=25.0&lon=121.5&height=20000');
    assert.equal(viewA.status, 200);
    assert.equal(viewA.headers['x-opensky-cache'], 'MISS');
    const globalSnap = await invoke('/');
    assert.equal(globalSnap.status, 200);
    assert.equal(globalSnap.headers['x-opensky-cache'], 'MISS');
    assert.equal(calls.length, 2);
    // 单槽时代这里会把 bbox 键踢掉而再打一次上游；LRU 下必须命中。
    const viewAgain = await invoke('/?lat=25.0&lon=121.5&height=20000');
    assert.equal(viewAgain.status, 200);
    assert.equal(viewAgain.headers['x-opensky-cache'], 'HIT');
    const globalAgain = await invoke('/');
    assert.equal(globalAgain.headers['x-opensky-cache'], 'HIT');
    assert.equal(calls.length, 2, '两个视图键各自命中，零额外上游调用');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ---------------- A-8：subscribe 校验与按源生效 ---------------- */

test('A-8 subscribe 载荷校验：合法 feed 归一化，非法/缺失一律 null', () => {
  assert.equal(normalizeSubscribeSrc({ src: 'opensky' }), 'opensky');
  assert.equal(normalizeSubscribeSrc({ src: ' ADSBFI ' }), 'adsbfi');
  assert.equal(normalizeSubscribeSrc({ src: 'adsblol' }), 'adsblol');
  assert.equal(normalizeSubscribeSrc({ src: 'demo' }), null);
  assert.equal(normalizeSubscribeSrc({ src: 'x'.repeat(100) }), null);
  assert.equal(normalizeSubscribeSrc({}), null);
  assert.equal(normalizeSubscribeSrc(null), null);
  assert.equal(normalizeSubscribeSrc('opensky'), null);
});

test('A-8 集成：subscribe 回执 ok/error，且 tick 按订阅源取快照', async () => {
  const fetchCalls = [];
  const httpServer = createServer((req, res) => res.end('ok'));
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = httpServer.address().port;
  const realtime = attachRealtime(httpServer, {
    fetcher: async (query) => {
      fetchCalls.push(query);
      return {
        status: 200,
        headers: {
          'x-flight-source': query.src === 'adsbfi' ? 'adsb.fi' : 'opensky',
        },
        body: JSON.stringify({ time: Date.now() / 1000, states: [[]] }),
      };
    },
  });
  const socket = ioClient(`http://127.0.0.1:${port}`, {
    path: '/adsb/socket.io',
    transports: ['polling'],
    reconnection: false,
  });
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    const ok = new Promise((resolve) => socket.once('subscribe:ok', resolve));
    socket.emit('subscribe', { src: 'adsbfi' });
    assert.deepEqual(await ok, { src: 'adsbfi' });
    const err = new Promise((resolve) =>
      socket.once('subscribe:error', resolve),
    );
    socket.emit('subscribe', { src: 'bogus' });
    const errPayload = await err;
    assert.equal(errPayload.error, 'invalid src');
    assert.deepEqual(errPayload.allowed, ['opensky', 'adsblol', 'adsbfi']);
    // 订阅生效：tick 以 { src: 'adsbfi' } 取快照并推给该 socket。
    // 用持久监听过滤：握手即推的 opensky 通知可能先到，不能吃掉 once。
    const notice = new Promise((resolve) => {
      const fn = (n) => {
        if (n.source === 'adsb.fi') {
          socket.off('flights:snapshot', fn);
          resolve(n);
        }
      };
      socket.on('flights:snapshot', fn);
    });
    await realtime.tick();
    const snapshot = await notice;
    assert.equal(snapshot.source, 'adsb.fi');
    assert.ok(
      fetchCalls.some((q) => q.src === 'adsbfi'),
      'tick 必须带上订阅源',
    );
  } finally {
    socket.disconnect();
    realtime.close();
    await new Promise((r) => httpServer.close(r));
  }
});

/* ---------------- D-2 / D-3 / E-6：统一与集中化钉住 ---------------- */

test('D-2 readCappedResponseText 是共享封顶读取器的 {tooLarge,text} 包装', async () => {
  const small = new globalThis.Response('{"ok":true}', {
    headers: { 'content-length': '11' },
  });
  assert.deepEqual(await readCappedResponseText(small, 1024), {
    tooLarge: false,
    text: '{"ok":true}',
  });
  const declaredTooBig = new globalThis.Response('x', {
    headers: { 'content-length': '999999' },
  });
  assert.deepEqual(await readCappedResponseText(declaredTooBig, 1024), {
    tooLarge: true,
    text: '',
  });
  const streamedTooBig = new globalThis.Response('a'.repeat(2048));
  assert.deepEqual(await readCappedResponseText(streamedTooBig, 1024), {
    tooLarge: true,
    text: '',
  });
});

test('D-3 adsb.fi 区域 URL 单一实现：默认 250nm 与 opensky 回退口径逐位一致', () => {
  assert.equal(
    adsbFiPointUrl(25, 51),
    'https://opendata.adsb.fi/api/v2/lat/25/lon/51/dist/250',
  );
  assert.equal(
    adsbFiPointUrl(26.25, 119.5, 100),
    'https://opendata.adsb.fi/api/v2/lat/26.25/lon/119.5/dist/100',
  );
});

test('E-6 超时预算集中化：数值与原硬编码一致（纯集中化，不改行为）', () => {
  assert.equal(
    OPENSKY_SNAPSHOT_TIMEOUT_MS,
    process.env.VERCEL ? 10_000 : 15_000,
  );
  assert.equal(OPENSKY_TIMEOUT_COOLDOWN_MS, 5 * 60_000);
  assert.equal(OPENSKY_TOKEN_TIMEOUT_MS, 15_000);
  assert.equal(OPENSKY_TRACK_TIMEOUT_MS, 8_000);
  assert.equal(ADSBLOL_MIL_TIMEOUT_MS, 12_000);
  assert.equal(ADSBLOL_POINT_TIMEOUT_MS, 8_000);
  assert.equal(ADSBFI_TIMEOUT_MS, 6_000);
  assert.equal(ADSBDB_TIMEOUT_MS, 8_000);
  assert.equal(HISTORY_QUERY_TIMEOUT_MS, 8_000);
  assert.equal(PHOTO_JSON_TIMEOUT_MS, 10_000);
  assert.equal(PHOTO_IMAGE_TIMEOUT_MS, 12_000);
  assert.equal(PHOTO_META_TIMEOUT_MS, 10_000);
  assert.equal(METAR_TIMEOUT_MS, 8_000);
  assert.equal(OPEN_METEO_TIMEOUT_MS, 8_000);
  assert.equal(IMAGERY_TILE_TIMEOUT_MS, 15_000);
});

test('in-place model and logo rewrites must revalidate, built chunks stay immutable', () => {
  assert.equal(
    cacheControlFor('/models/csl/types/b744.glb'),
    'public, max-age=0, must-revalidate',
  );
  assert.equal(
    cacheControlFor('D:\\FlightWeb\\flight-web\\public\\models\\b789.glb'),
    'public, max-age=0, must-revalidate',
  );
  assert.equal(
    cacheControlFor('/assets/logos/QXE.png'),
    'public, max-age=0, must-revalidate',
  );
  assert.equal(
    cacheControlFor('/assets/index-BqpLzOen.css'),
    'public, max-age=31536000, immutable',
  );
  assert.equal(cacheControlFor('/terrain/x/layer.json'), 'no-cache');
  assert.equal(cacheControlFor('/index.html'), 'no-cache');
});

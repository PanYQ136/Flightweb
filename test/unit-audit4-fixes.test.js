import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { trackBackfillProxies } from '../server/providers/aircraft/tracks.js';
import { adsbFiProxy } from '../server/providers/aircraft/adsbfi.js';
import { trackHistoryProxy } from '../server/providers/aircraft/history.js';
import { openSkyHistoryProxies } from '../server/providers/aircraft/flightHistory.js';
import { metarProxy, createMetar } from '../server/providers/weather/metar.js';
import { tafProxy, createTaf } from '../server/providers/weather/taf.js';
import { openMeteoProxy } from '../server/providers/weather/openMeteo.js';
import { currentWeatherProxy } from '../server/providers/weather/currentWeather.js';
import { terrainHeightsProxy } from '../server/providers/terrain.js';
import {
  admitCostBearing,
  admitSameSite,
  admitSameSiteKeyless,
} from '../server/providers/common/same-site.js';
import {
  sourceHealthSnapshot,
  resetSourceHealth,
} from '../server/providers/common/source-chain.js';
import { sourceHealthProxy } from '../server/providers/common/source-health.js';

function makeMockRes() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.writableEnded = false;
  res.body = null;
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  };
  res.end = (chunk) => {
    res.body = chunk ?? null;
    res.writableEnded = true;
  };
  return res;
}

function makeFakeServer() {
  const routes = new Map();
  return {
    middlewares: {
      use(path, handler) {
        routes.set(path, handler);
      },
    },
    get(path) {
      return routes.get(path);
    },
  };
}

test('1. tracks.js coalesces body read so concurrent waiters do not throw ReadableStream is locked', async () => {
  resetSourceHealth();
  let readerCalls = 0;
  let resolveFetch;
  const payload = JSON.stringify({
    icao24: 'aa1122',
    path: [
      [1000, 1.0, 103.0, 1000, 90, 0],
      [1060, 1.1, 103.1, 1100, 90, 0],
    ],
  });
  const encoded = new globalThis.TextEncoder().encode(payload);
  const server = makeFakeServer();
  const plugin = trackBackfillProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  });
  plugin.configureServer(server);
  const handler = server.get('/api/flights/track');

  const reqA = {
    method: 'GET',
    url: '/api/flights/track?icao24=aa1122',
    headers: { host: 'localhost:4325' },
  };
  const resA = makeMockRes();
  const reqB = {
    method: 'GET',
    url: '/api/flights/track?icao24=aa1122',
    headers: { host: 'localhost:4325' },
  };
  const resB = makeMockRes();

  const pA = handler(reqA, resA);
  const pB = handler(reqB, resB);
  await new Promise((r) => setTimeout(r, 15));

  resolveFetch({
    ok: true,
    status: 200,
    headers: new globalThis.Headers({}),
    body: {
      getReader() {
        readerCalls += 1;
        if (readerCalls > 1) {
          throw new TypeError('ReadableStream is locked');
        }
        let done = false;
        return {
          async read() {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value: encoded };
          },
          releaseLock() {},
          async cancel() {},
        };
      },
    },
  });

  await Promise.all([pA, pB]);
  assert.equal(readerCalls, 1);
  assert.equal(resA.statusCode, 200);
  assert.equal(resB.statusCode, 200);
  assert.equal(resA.body, payload);
  assert.equal(resB.body, payload);
  const health = sourceHealthSnapshot().find(
    (entry) => entry.capability === 'track' && entry.source === 'opensky',
  );
  assert.equal(health?.ok, true);
});

test('2. tracks.js evicts aborted sharedFetches entry immediately so new request does not reuse it', async () => {
  let fetchCalls = 0;
  let secondResolve;
  const server = makeFakeServer();
  const plugin = trackBackfillProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return new Promise(() => {});
      }
      return new Promise((resolve) => {
        secondResolve = resolve;
      });
    },
  });
  plugin.configureServer(server);
  const handler = server.get('/api/flights/track');

  const reqA = {
    method: 'GET',
    url: '/api/flights/track?icao24=bb3344',
    headers: { host: 'localhost:4325' },
  };
  const resA = makeMockRes();
  const pA = handler(reqA, resA);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls, 1);

  resA.emit('close');
  await pA;

  const reqC = {
    method: 'GET',
    url: '/api/flights/track?icao24=bb3344',
    headers: { host: 'localhost:4325' },
  };
  const resC = makeMockRes();
  const pC = handler(reqC, resC);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls, 2);

  const payload = JSON.stringify({
    icao24: 'bb3344',
    path: [
      [1000, 1.0, 103.0, 1000, 90, 0],
      [1060, 1.1, 103.1, 1100, 90, 0],
    ],
  });
  secondResolve(new globalThis.Response(payload, { status: 200 }));
  await pC;
  assert.equal(resC.statusCode, 200);
  assert.equal(resC.body, payload);
});

test('3. HEAD requests omit response bodies on previously missed routes', async () => {
  const server = makeFakeServer();
  const fi = adsbFiProxy({
    fetchImpl: async () => {
      throw new Error('upstream down');
    },
  });
  fi.configureServer(server);
  trackHistoryProxy().configureServer(server);
  openSkyHistoryProxies().configureServer(server);
  metarProxy().configureServer(server);
  tafProxy().configureServer(server);
  openMeteoProxy().configureServer(server);
  currentWeatherProxy().configureServer(server);
  terrainHeightsProxy().configureServer(server);

  const fiHexRes = makeMockRes();
  fiHexRes.requestMethod = 'HEAD';
  await fi.metaHandler(
    {
      method: 'HEAD',
      url: '/?hex=abc123',
      headers: { host: 'localhost:4325' },
    },
    fiHexRes,
  );
  assert.equal(fiHexRes.statusCode, 502);
  assert.equal(fiHexRes.body, null);

  const histRes = makeMockRes();
  await server.get('/api/flights/track/local')(
    {
      method: 'HEAD',
      url: '/?icao24=bad',
      headers: { host: 'localhost:4325' },
    },
    histRes,
  );
  assert.equal(histRes.statusCode, 400);
  assert.equal(histRes.body, null);

  for (const [path, url] of [
    ['/api/flights/history', '/?icao24=bad'],
    ['/api/airport/flights', '/?icao=bad'],
    ['/api/airport/flights', '/?icao=KJFK&kind=bad'],
  ]) {
    const res = makeMockRes();
    await server.get(path)(
      { method: 'HEAD', url, headers: { host: 'localhost:4325' } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body, null);
  }

  const historyFailServer = makeFakeServer();
  openSkyHistoryProxies({
    tokenProvider: async () => {
      throw new Error('token down');
    },
  }).configureServer(historyFailServer);
  const historyFailRes = makeMockRes();
  await historyFailServer.get('/api/flights/history')(
    {
      method: 'HEAD',
      url: '/?icao24=abc123',
      headers: { host: 'localhost:4325' },
    },
    historyFailRes,
  );
  assert.equal(historyFailRes.statusCode, 502);
  assert.equal(historyFailRes.body, null);

  for (const [path, url] of [
    ['/api/metar', '/?icao=BAD'],
    ['/api/taf', '/?icao=BAD'],
    ['/api/open-meteo', '/?lat=bad&lon=bad'],
    ['/api/weather-current', '/?lat=bad&lon=bad'],
  ]) {
    const res = makeMockRes();
    await server.get(path)(
      { method: 'HEAD', url, headers: { host: 'localhost:4325' } },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, null);
  }

  const terrainRes = makeMockRes();
  await server.get('/api/terrain/heights')(
    {
      method: 'HEAD',
      url: '/?points=bad',
      headers: { host: 'localhost:4325' },
    },
    terrainRes,
  );
  assert.equal(terrainRes.statusCode, 400);
  assert.equal(terrainRes.body, null);

  const gateReq = {
    method: 'HEAD',
    headers: { host: 'localhost:4325', origin: 'https://evil.example' },
  };
  const gateRes1 = makeMockRes();
  assert.equal(admitSameSite(gateReq, gateRes1), true);
  assert.equal(gateRes1.statusCode, 403);
  assert.equal(gateRes1.body, null);

  const gateRes2 = makeMockRes();
  assert.equal(admitSameSiteKeyless(gateReq, gateRes2), true);
  assert.equal(gateRes2.statusCode, 403);
  assert.equal(gateRes2.body, null);
});

test('3b. cost-bearing routes trust loopback proxies and explicit opt-in', () => {
  const prev = process.env.FLIGHTWEB_TRUST_PROXY;
  const prevAllowed = process.env.FLIGHTWEB_ALLOWED_HOSTS;
  const proxied = {
    method: 'GET',
    headers: { host: 'localhost:4325', 'x-forwarded-proto': 'https' },
  };
  const loopbackProxied = {
    ...proxied,
    socket: { remoteAddress: '127.0.0.1' },
  };
  const publicOrigin = {
    ...loopbackProxied,
    headers: {
      host: '127.0.0.1:4325',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'flight.example.com',
      origin: 'https://flight.example.com',
      'sec-fetch-site': 'same-origin',
    },
  };
  const crossSite = {
    ...publicOrigin,
    headers: {
      ...publicOrigin.headers,
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    },
  };
  try {
    delete process.env.FLIGHTWEB_TRUST_PROXY;
    delete process.env.FLIGHTWEB_ALLOWED_HOSTS;
    const strictRes = makeMockRes();
    // Remote peer: strict same-origin, forwarding headers are refused before a
    // key is spent.
    assert.equal(admitCostBearing(proxied, strictRes), true);
    assert.equal(strictRes.statusCode, 403);

    // Loopback Nginx/Cloudflare Tunnel is the documented domestic deployment;
    // it is trusted automatically, and the browser checks still run.
    const loopbackRes = makeMockRes();
    assert.equal(admitCostBearing(loopbackProxied, loopbackRes), false);
    assert.equal(loopbackRes.statusCode, 0);

    const originRes = makeMockRes();
    // R4-01：未列入 FLIGHTWEB_ALLOWED_HOSTS 的 X-Forwarded-Host 不能替代
    // 上游 Host，即使 Origin 看起来与它同源也拒绝。
    assert.equal(admitCostBearing(publicOrigin, originRes), true);
    assert.equal(originRes.statusCode, 403);

    process.env.FLIGHTWEB_ALLOWED_HOSTS = 'flight.example.com';
    const allowedOriginRes = makeMockRes();
    assert.equal(admitCostBearing(publicOrigin, allowedOriginRes), false);
    assert.equal(allowedOriginRes.statusCode, 0);

    const crossRes = makeMockRes();
    assert.equal(admitCostBearing(crossSite, crossRes), true);
    assert.equal(crossRes.statusCode, 403);

    // Explicit reverse-proxy allow-list: forwarding headers are accepted only
    // from the listed exit IP, and the browser-origin checks still run.
    process.env.FLIGHTWEB_TRUST_PROXY = '10.0.0.2';
    const optInRes = makeMockRes();
    assert.equal(
      admitCostBearing(
        { ...proxied, socket: { remoteAddress: '10.0.0.2' } },
        optInRes,
      ),
      false,
    );
    assert.equal(optInRes.statusCode, 0);

    // A boolean opt-in no longer trusts arbitrary remote peers: on its own it
    // would let any direct client forge XFF and mint fresh quota.
    process.env.FLIGHTWEB_TRUST_PROXY = '1';
    const boolRes = makeMockRes();
    assert.equal(
      admitCostBearing(
        { ...proxied, socket: { remoteAddress: '10.0.0.2' } },
        boolRes,
      ),
      true,
    );
    assert.equal(boolRes.statusCode, 403);
  } finally {
    if (prev === undefined) delete process.env.FLIGHTWEB_TRUST_PROXY;
    else process.env.FLIGHTWEB_TRUST_PROXY = prev;
    if (prevAllowed === undefined) delete process.env.FLIGHTWEB_ALLOWED_HOSTS;
    else process.env.FLIGHTWEB_ALLOWED_HOSTS = prevAllowed;
  }
});

test('5. metrics auth HEAD failures omit response bodies', async () => {
  const prev = process.env.FLIGHTWEB_METRICS_TOKEN;
  const server = makeFakeServer();
  sourceHealthProxy().configureServer(server);
  try {
    process.env.FLIGHTWEB_METRICS_TOKEN = 'secret';
    const unauthorized = makeMockRes();
    await server.get('/api/metrics')(
      {
        method: 'HEAD',
        url: '/api/metrics',
        headers: { host: 'localhost:4325' },
      },
      unauthorized,
    );
    assert.equal(unauthorized.statusCode, 401);
    assert.equal(unauthorized.body, null);

    delete process.env.FLIGHTWEB_METRICS_TOKEN;
    const forbidden = makeMockRes();
    await server.get('/api/metrics')(
      {
        method: 'HEAD',
        url: '/api/metrics',
        headers: { host: 'example.com' },
      },
      forbidden,
    );
    assert.equal(forbidden.statusCode, 403);
    assert.equal(forbidden.body, null);
  } finally {
    if (prev === undefined) delete process.env.FLIGHTWEB_METRICS_TOKEN;
    else process.env.FLIGHTWEB_METRICS_TOKEN = prev;
  }
});

test('4. tracks.js combineSignals fallback cleans up sibling listener without AbortSignal.any', async () => {
  const origAny = AbortSignal.any;
  AbortSignal.any = undefined;
  try {
    const server = makeFakeServer();
    const plugin = trackBackfillProxies({
      tokenProvider: async () => 'tok',
      fetchImpl: async () =>
        new globalThis.Response('{"path":[]}', { status: 200 }),
    });
    plugin.configureServer(server);
    const res = makeMockRes();
    await server.get('/api/flights/track')(
      {
        method: 'GET',
        url: '/api/flights/track?icao24=cc5566',
        headers: { host: 'localhost:4325' },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
  } finally {
    AbortSignal.any = origAny;
  }
});

test('6. flightHistory still serves when AbortSignal.any is unavailable', async () => {
  resetSourceHealth();
  const origAny = AbortSignal.any;
  AbortSignal.any = undefined;
  try {
    const server = makeFakeServer();
    openSkyHistoryProxies({
      tokenProvider: async () => 'tok',
      fetchImpl: async () =>
        new globalThis.Response(JSON.stringify([]), { status: 200 }),
    }).configureServer(server);
    const res = makeMockRes();
    await server.get('/api/flights/history')(
      {
        method: 'GET',
        url: '/?icao24=abc123&days=1',
        headers: { host: 'localhost:4325' },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes('"icao24":"abc123"'));
  } finally {
    AbortSignal.any = origAny;
  }
});

test('7. flightHistory coalesces identical in-flight requests', async () => {
  resetSourceHealth();
  let fetchCalls = 0;
  let resolveFetch;
  const server = makeFakeServer();
  openSkyHistoryProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: async () => {
      fetchCalls += 1;
      await new Promise((resolve) => {
        resolveFetch = resolve;
      });
      return new globalThis.Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  }).configureServer(server);
  const handler = server.get('/api/flights/history');
  const req = (url) => ({
    method: 'GET',
    url,
    headers: { host: 'localhost:4325' },
  });
  const resA = makeMockRes();
  const resB = makeMockRes();
  const pA = handler(req('/?icao24=abc123&days=1'), resA);
  const pB = handler(req('/?icao24=abc123&days=1'), resB);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(
    fetchCalls,
    1,
    'same uncached query must share one upstream fetch',
  );
  resolveFetch();
  await Promise.all([pA, pB]);
  assert.equal(resA.statusCode, 200);
  assert.equal(resB.statusCode, 200);
  assert.ok(resA.body.includes('"icao24":"abc123"'));
  assert.ok(resB.body.includes('"icao24":"abc123"'));
  assert.equal(resA.headers['x-history-cache'], 'MISS');
  assert.equal(resB.headers['x-history-cache'], 'COALESCED');
});

test('7b. flightHistory keeps shared fetch alive while any waiter remains', async () => {
  resetSourceHealth();
  let seenSignal = null;
  let resolveFetch;
  const server = makeFakeServer();
  openSkyHistoryProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: (_url, { signal }) => {
      seenSignal = signal;
      return new Promise((resolve) => {
        resolveFetch = () =>
          resolve(
            new globalThis.Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
      });
    },
  }).configureServer(server);
  const handler = server.get('/api/flights/history');
  const req = {
    method: 'GET',
    url: '/?icao24=abc123&days=1',
    headers: { host: 'localhost:4325' },
  };
  const resA = makeMockRes();
  const resB = makeMockRes();
  const pA = handler(req, resA);
  const pB = handler(req, resB);
  await new Promise((resolve) => setTimeout(resolve, 15));
  resA.emit('close');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(
    seenSignal?.aborted,
    false,
    'one waiter leaving must not cancel the other',
  );
  resolveFetch();
  await Promise.all([pA, pB]);
  assert.equal(resA.writableEnded, false);
  assert.equal(resB.statusCode, 200);
  assert.ok(resB.body.includes('"icao24":"abc123"'));
});

test('8. flightHistory 502 does not echo upstream or internal detail', async () => {
  resetSourceHealth();
  const server = makeFakeServer();
  openSkyHistoryProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: async () => {
      throw new Error('internal-secret-token');
    },
  }).configureServer(server);
  const res = makeMockRes();
  await server.get('/api/flights/history')(
    {
      method: 'GET',
      url: '/?icao24=abc123&days=1',
      headers: { host: 'localhost:4325' },
    },
    res,
  );
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.includes('internal-secret-token'), false);
  assert.equal(JSON.parse(res.body).detail, undefined);
});

function weatherMetarSample(id) {
  return {
    icaoId: id,
    rawOb: `METAR ${id} 131200Z 18008KT 6000 FEW030 12/M03 Q1013`,
    fltCat: 'VFR',
    temp: 12,
    dewp: -3,
    wdir: 180,
    wspd: 8,
    visib: '4',
    clouds: [{ cover: 'FEW', base: 3000 }],
    reportTime: '2026-12-13T12:00:00Z',
  };
}

function weatherTafSample(id) {
  return {
    icaoId: id,
    rawTAF: `TAF ${id} 131100Z 1312/1418 18008KT 6000 FEW030`,
    issueTime: '2026-12-13T11:00:00Z',
    validTimeFrom: 1765630800,
    validTimeTo: 1765736400,
    fcsts: [],
  };
}

async function exerciseWeatherLru(provider, sample, prefix, count, retained) {
  let calls = 0;
  const wrapped = provider({
    fetchImpl: async (url) => {
      calls += 1;
      const id = new URL(url).searchParams.get('ids');
      return { ok: true, json: async () => [sample(id)] };
    },
  });
  for (let i = 0; i < count; i += 1) {
    const id = `${prefix}${i.toString(16).padStart(3, '0')}`.toUpperCase();
    await wrapped.get(id);
  }
  assert.equal(calls, count);
  const before = calls;
  await wrapped.get(retained);
  assert.equal(calls, before, '旧实现 cache.clear() 会误删仍在窗口内的热缓存');
}

test('9. METAR/TAF 超容时按最旧淘汰且并发未命中单飞', async () => {
  await exerciseWeatherLru(createMetar, weatherMetarSample, 'W', 513, 'W001');
  await exerciseWeatherLru(createTaf, weatherTafSample, 'T', 257, 'T001');

  let fetchCalls = 0;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const metar = createMetar({
    fetchImpl: async () => {
      fetchCalls += 1;
      await pending;
      return { ok: true, json: async () => [weatherMetarSample('ZBAA')] };
    },
  });
  const requests = Array.from({ length: 5 }, () => metar.get('ZBAA'));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fetchCalls, 1, 'same ICAO must share one upstream fetch');
  release();
  const results = await Promise.all(requests);
  assert.equal(results.length, 5);
  assert.ok(results.every((row) => row.metar?.icao === 'ZBAA'));

  let tafCalls = 0;
  const taf = createTaf({
    fetchImpl: async () => {
      tafCalls += 1;
      return { ok: true, json: async () => [weatherTafSample('ZBAA')] };
    },
  });
  const [first, second] = await Promise.all([taf.get('ZBAA'), taf.get('ZBAA')]);
  assert.equal(tafCalls, 1);
  assert.equal(first.taf.icao, 'ZBAA');
  assert.equal(second.taf.icao, 'ZBAA');
});

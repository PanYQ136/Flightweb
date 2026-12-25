import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTyphoons,
  normalizeNhcPayload,
  normalizeStorm,
  parseStormCoord,
  typhoonProxy,
} from '../server/providers/hazards/typhoon.js';
import {
  parseStorms,
  resolveTrackedRoute,
} from '../src/ui/weatherSuite.js';
import { measureCirclePoints } from '../src/ui/mapTools.js';
import { computeNightFactor } from '../src/adapter/cesium/cityBuildings.js';
import { isLocalHostAuthority } from '../src/localRequestGate.mjs';

const BASE_MS = Date.parse('2026-12-25T00:00:00.000Z');

const NHC_STORM = {
  id: 'al142026',
  binNumber: 'AL142026',
  name: '  Gamma  ',
  classification: 'HU',
  intensity: '85',
  pressure: '975',
  latitude: '24.3N',
  longitude: '86.5W',
  latitudeNumeric: 24.3,
  longitudeNumeric: -86.5,
  movementDir: '315',
  movementSpeed: '12',
  lastUpdate: '2026-12-25T00:00:00Z',
};

function makeRes(body, { ok = true, status = 200 } = {}) {
  const text = JSON.stringify(body);
  const headers = new globalThis.Headers({
    'content-type': 'application/json',
  });
  return {
    ok,
    status,
    headers,
    body: new globalThis.ReadableStream({
      start(controller) {
        controller.enqueue(new globalThis.TextEncoder().encode(text));
        controller.close();
      },
    }),
  };
}

function makeReqRes({ method = 'GET', ip = '127.0.0.1' } = {}) {
  const req = {
    method,
    url: '/',
    originalUrl: '/api/typhoon',
    headers: { host: 'localhost:5173', 'sec-fetch-site': 'same-origin' },
    socket: { remoteAddress: ip },
    resume() {},
  };
  let statusCode = 0;
  const headers = {};
  let body = '';
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code) {
      statusCode = code;
    },
    setHeader(key, value) {
      headers[String(key).toLowerCase()] = value;
    },
    getHeader(key) {
      return headers[String(key).toLowerCase()];
    },
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) {
        headers[String(k).toLowerCase()] = v;
      }
    },
    end(chunk) {
      if (chunk !== undefined) body += String(chunk);
    },
  };
  return {
    req,
    res,
    snapshot: () => ({ statusCode, headers, body }),
  };
}

function mountProxy(options) {
  const plugin = typhoonProxy(options);
  let handler = null;
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        if (path === '/api/typhoon') handler = fn;
      },
    },
  });
  assert.ok(handler);
  return handler;
}

test('parseStormCoord accepts NHC hemisphere strings and numeric forms', () => {
  assert.equal(parseStormCoord(undefined, '24.3N', 'N', 'S'), 24.3);
  assert.equal(parseStormCoord(undefined, '86.5W', 'E', 'W'), -86.5);
  assert.equal(parseStormCoord(undefined, '12.0S', 'N', 'S'), -12);
  assert.equal(parseStormCoord(undefined, '140.2E', 'E', 'W'), 140.2);
  assert.equal(parseStormCoord(12.5, 'bogus', 'N', 'S'), 12.5);
  assert.equal(parseStormCoord(undefined, 12.5, 'N', 'S'), 12.5);
  assert.equal(parseStormCoord(undefined, '12.5', 'N', 'S'), null);
  assert.equal(parseStormCoord(undefined, '12.5X', 'N', 'S'), null);
  assert.equal(parseStormCoord(undefined, '91N', 'N', 'S'), 91);
});

test('normalizeStorm projects whitelist and rejects bad coords/name', () => {
  const s = normalizeStorm(NHC_STORM);
  assert.deepEqual(Object.keys(s).sort(), [
    'classification',
    'id',
    'intensityKt',
    'lastUpdate',
    'lat',
    'lon',
    'movementDir',
    'movementSpeedKt',
    'name',
    'pressureMb',
  ]);
  assert.equal(s.name, 'Gamma');
  assert.equal(s.lat, 24.3);
  assert.equal(s.lon, -86.5);
  assert.equal(s.intensityKt, 85);
  assert.equal(s.pressureMb, 975);

  const fromStrings = normalizeStorm({
    ...NHC_STORM,
    latitudeNumeric: null,
    longitudeNumeric: null,
  });
  assert.equal(fromStrings.lat, 24.3);
  assert.equal(fromStrings.lon, -86.5);

  assert.equal(
    normalizeStorm({
      ...NHC_STORM,
      latitudeNumeric: null,
      latitude: '95N',
    }),
    null,
  );
  assert.equal(
    normalizeStorm({
      ...NHC_STORM,
      latitudeNumeric: null,
      longitudeNumeric: null,
      latitude: 'x',
    }),
    null,
  );
  assert.equal(
    normalizeStorm({ ...NHC_STORM, name: '   ', binNumber: '' }),
    null,
  );
  // Invalid numeric field falls back to the hemisphere string when present.
  assert.equal(
    normalizeStorm({ ...NHC_STORM, latitudeNumeric: 'x' }).lat,
    24.3,
  );
  assert.equal(normalizeStorm(null), null);
});

test('normalizeNhcPayload treats missing activeStorms as invalid (not empty)', () => {
  assert.equal(normalizeNhcPayload(null), null);
  assert.equal(normalizeNhcPayload({}), null);
  assert.equal(normalizeNhcPayload({ activeStorms: 'nope' }), null);
  assert.deepEqual(normalizeNhcPayload({ activeStorms: [] }), {
    storms: [],
    upstreamCount: 0,
    skipped: 0,
  });
  const mixed = normalizeNhcPayload({
    activeStorms: [
      NHC_STORM,
      {
        ...NHC_STORM,
        name: 'BAD',
        latitudeNumeric: null,
        longitudeNumeric: null,
        latitude: null,
      },
    ],
  });
  assert.equal(mixed.storms.length, 1);
  assert.equal(mixed.skipped, 1);
});

test('parseStorms (client) parses NHC numeric + hemisphere strings', () => {
  const list = parseStorms({
    activeStorms: [
      NHC_STORM,
      {
        name: 'StringOnly',
        latitude: '14.2N',
        longitude: '120.5W',
        classification: 'TS',
      },
      { name: 'Broken', latitude: null, longitude: null },
    ],
  });
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    name: 'Gamma',
    lat: 24.3,
    lon: -86.5,
    category: 'HU',
  });
  assert.equal(list[1].lat, 14.2);
  assert.equal(list[1].lon, -120.5);
});

test('resolveTrackedRoute supports real getTrackedDetail shape (top strings + route objects)', () => {
  const live = {
    origin: 'NCE',
    destination: 'ORY',
    route: {
      origin: {
        code: 'NCE',
        iata: 'NCE',
        icao: 'LFMN',
        lat: 43.6584,
        lon: 7.21587,
      },
      destination: {
        code: 'ORY',
        iata: 'ORY',
        icao: 'LFPO',
        lat: 48.72333,
        lon: 2.37944,
      },
    },
    enrichment: { route: 'done' },
  };
  const resolved = resolveTrackedRoute(live);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.origin.icao, 'LFMN');
  assert.equal(resolved.origin.iata, 'NCE');
  assert.equal(resolved.origin.code, 'NCE');
  assert.equal(resolved.origin.lat, 43.6584);
  assert.equal(resolved.destination.icao, 'LFPO');
  assert.equal(resolved.destination.lon, 2.37944);

  const stringOnly = resolveTrackedRoute({
    origin: 'ZBAD',
    destination: 'zbAa',
    route: {},
  });
  assert.equal(stringOnly.ok, true);
  assert.equal(stringOnly.origin.icao, 'ZBAD');
  assert.equal(stringOnly.destination.icao, 'ZBAA');

  const loading = resolveTrackedRoute({
    enrichment: { route: 'pending' },
  });
  assert.equal(loading.ok, false);
  assert.equal(loading.level, 'info');
  assert.equal(loading.messageKey, 'Route data is still loading');

  const incomplete = resolveTrackedRoute({
    origin: 'NCE',
    destination: '',
    route: { origin: { code: 'NCE', icao: 'LFMN' } },
  });
  assert.equal(incomplete.messageKey, 'Tracked flight has incomplete route data');

  const same = resolveTrackedRoute({
    origin: 'NCE',
    destination: 'NCE',
  });
  assert.equal(same.messageKey, 'Tracked flight has invalid route endpoints');

  const missing = resolveTrackedRoute({});
  assert.equal(missing.messageKey, 'Select a flight with a known route first');
});

test('measureCirclePoints stays continuous across the antimeridian', () => {
  const pts = measureCirclePoints(0, 179.9, 50_000, 72);
  for (let i = 1; i < pts.length; i += 1) {
    assert.ok(
      Math.abs(pts[i][0] - pts[i - 1][0]) < 2,
      `lon jump at ${i}: ${pts[i - 1][0]} -> ${pts[i][0]}`,
    );
  }
  assert.ok(pts.some((p) => p[0] > 180));
  const west = measureCirclePoints(0, -179.9, 50_000, 72);
  for (let i = 1; i < west.length; i += 1) {
    assert.ok(Math.abs(west[i][0] - west[i - 1][0]) < 2);
  }
  assert.ok(west.some((p) => p[0] < -180));
  assert.deepEqual(measureCirclePoints(Number.NaN, 116.4), []);
  assert.deepEqual(measureCirclePoints(39.9, Number.POSITIVE_INFINITY), []);
  for (const p of measureCirclePoints(31.2, 121.5)) {
    assert.ok(Number.isFinite(p[0]) && Number.isFinite(p[1]));
  }
});

test('computeNightFactor is a smooth 0..1 ramp pinned to sun elevation', () => {
  assert.equal(computeNightFactor(30), 0);
  assert.equal(computeNightFactor(6), 0);
  assert.equal(computeNightFactor(7), 0);
  assert.equal(computeNightFactor(-8), 1);
  assert.equal(computeNightFactor(-20), 1);
  assert.ok(computeNightFactor(0) > 0.2 && computeNightFactor(0) < 0.8);
  assert.ok(computeNightFactor(-5) > computeNightFactor(0));
  assert.ok(computeNightFactor(0) > computeNightFactor(4));
  assert.equal(computeNightFactor(undefined), 0);
  assert.equal(computeNightFactor(Number.NaN), 0);
});

test('createTyphoons single-flight, empty cache, and no fake empty on outage', async () => {
  let clock = BASE_MS;
  let calls = 0;
  let mode = 'ok';
  const provider = createTyphoons({
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      if (mode === 'ok') return makeRes({ activeStorms: [NHC_STORM] });
      if (mode === 'empty') return makeRes({ activeStorms: [] });
      if (mode === 'invalid') return makeRes({ nonsense: true });
      if (mode === 'timeout') {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      return makeRes({}, { ok: false, status: 503 });
    },
  });

  const [a, b] = await Promise.all([provider.get(), provider.get()]);
  assert.equal(calls, 1);
  assert.equal(a.ok, true);
  assert.equal(a.returned, 1);
  assert.equal(a.activeStorms[0].name, 'Gamma');
  assert.equal(b.activeStorms[0].name, 'Gamma');

  clock = BASE_MS + 301_000;
  mode = 'down';
  const stale = await provider.get();
  assert.equal(stale.ok, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.degraded, true);
  assert.equal(stale.error, 'upstream_unavailable');
  assert.equal(stale.activeStorms[0].name, 'Gamma');

  provider._reset();
  calls = 0;
  clock = BASE_MS;
  mode = 'empty';
  const empty = await provider.get();
  assert.equal(empty.ok, true);
  assert.equal(empty.returned, 0);
  assert.deepEqual(empty.activeStorms, []);
  // Empty answer cached briefly: 30s later still no extra request.
  clock = BASE_MS + 30_000;
  await provider.get();
  assert.equal(calls, 1);
  // After 60s empty TTL expiry, outage must NOT replay the empty answer as fresh.
  clock = BASE_MS + 61_000;
  mode = 'down';
  const down = await provider.get();
  assert.equal(down.ok, false);
  assert.equal(down.httpStatus, 502);
  assert.equal(down.error, 'upstream_error');
  assert.deepEqual(down.activeStorms, []);

  provider._reset();
  calls = 0;
  mode = 'timeout';
  clock = BASE_MS;
  const timeout = await provider.get();
  assert.equal(timeout.ok, false);
  assert.equal(timeout.httpStatus, 504);
  assert.equal(timeout.error, 'upstream_timeout');

  provider._reset();
  calls = 0;
  mode = 'invalid';
  clock = BASE_MS;
  const invalid = await provider.get();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.httpStatus, 502);
  assert.equal(invalid.error, 'upstream_error');
});

test('typhoonProxy enforces 405, 429, HEAD, stale no-store, and failure status', async () => {
  let clock = BASE_MS;
  let mode = 'ok';
  const handler = mountProxy({
    now: () => clock,
    fetchImpl: async () => {
      if (mode === 'ok') return makeRes({ activeStorms: [NHC_STORM] });
      return makeRes({}, { ok: false, status: 500 });
    },
  });

  const post = makeReqRes({ method: 'POST' });
  await handler(post.req, post.res);
  assert.equal(post.snapshot().statusCode, 405);

  const okGet = makeReqRes({ method: 'GET' });
  await handler(okGet.req, okGet.res);
  assert.equal(okGet.snapshot().statusCode, 200);
  assert.equal(
    okGet.snapshot().headers['cache-control'],
    'private, max-age=30',
  );
  assert.equal(okGet.snapshot().headers['x-source'], 'nhc-typhoon');
  assert.equal(JSON.parse(okGet.snapshot().body).activeStorms.length, 1);

  const okHead = makeReqRes({ method: 'HEAD' });
  await handler(okHead.req, okHead.res);
  assert.equal(okHead.snapshot().statusCode, 200);
  assert.equal(okHead.snapshot().body, '');

  clock += 301_000;
  mode = 'down';
  const staleGet = makeReqRes({ method: 'GET', ip: '10.0.0.2' });
  await handler(staleGet.req, staleGet.res);
  assert.equal(staleGet.snapshot().statusCode, 200);
  assert.equal(staleGet.snapshot().headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(staleGet.snapshot().body).stale, true);

  let last429 = null;
  for (let i = 0; i < 31; i += 1) {
    const rr = makeReqRes({ method: 'HEAD', ip: '10.0.0.9' });
    await handler(rr.req, rr.res);
    last429 = rr.snapshot();
  }
  assert.equal(last429.statusCode, 429);
  assert.equal(last429.headers['retry-after'], '10');
  assert.equal(last429.headers['cache-control'], 'no-store');
  assert.equal(last429.body, '');

  const downHandler = mountProxy({
    now: () => BASE_MS,
    fetchImpl: async () => makeRes({}, { ok: false, status: 503 }),
  });
  const unavail = makeReqRes({ method: 'GET', ip: '10.0.0.3' });
  await downHandler(unavail.req, unavail.res);
  const snap = unavail.snapshot();
  assert.equal(snap.statusCode, 502);
  assert.equal(snap.headers['cache-control'], 'no-store');
  const body = JSON.parse(snap.body);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'upstream_error');
  assert.deepEqual(body.activeStorms, []);

  // R4-09：504 超时响应同样必须 no-store；失败冷却（负缓存）到期后重试成功带 max-age。
  const timeoutErr = new Error('upstream timed out');
  timeoutErr.name = 'AbortError';
  const timeoutHandler = mountProxy({
    now: () => BASE_MS,
    fetchImpl: async () => {
      throw timeoutErr;
    },
  });
  const timedOut = makeReqRes({ method: 'GET', ip: '10.0.0.4' });
  await timeoutHandler(timedOut.req, timedOut.res);
  const tSnap = timedOut.snapshot();
  assert.equal(tSnap.statusCode, 504);
  assert.equal(tSnap.headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(tSnap.body).error, 'upstream_timeout');
});

test('isLocalHostAuthority classifies loopback/LAN names and rejects public hosts', () => {
  for (const host of [
    'localhost:4325',
    'LOCALHOST:4325',
    'localhost.:4325',
    'flight.localhost',
    'flightweb.local:4325',
    'flightweb.lan',
    'printer:631',
    '127.0.0.1:4325',
    '127.8.9.1',
    '10.0.0.5:4325',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.20:4325',
    '169.254.1.1',
    '100.64.0.1',
    '[::1]:4325',
    '[::ffff:127.0.0.1]:4325',
    '[fd12:3456::1]:4325',
    '[fe80::1]:4325',
  ]) {
    assert.equal(isLocalHostAuthority(host, []), true, host);
  }
  for (const host of [
    '',
    undefined,
    'evil.example:4325',
    'flightweb.example.com',
    '172.32.0.1',
    '8.8.8.8',
    'localhost.evil.com',
    '127.0.0.1.evil.com',
    'user@127.0.0.1',
    '127.0.0.1:4325@evil.com',
    '127.0.0.1:4325/evil',
    '[::ffff:8.8.8.8]:4325',
  ]) {
    assert.equal(isLocalHostAuthority(host, []), false, String(host));
  }
  assert.equal(
    isLocalHostAuthority('flightweb.example.com:443', ['flightweb.example.com']),
    true,
  );
  assert.equal(
    isLocalHostAuthority('FLIGHTWEB.EXAMPLE.COM:443', [
      '  flightweb.example.com. ',
    ]),
    true,
  );
  // 白名单中的通配符/协议/路径/空项不能放宽守卫。
  for (const host of ['evil.example', 'https://bad.com', 'path.example']) {
    assert.equal(
      isLocalHostAuthority(host, [
        ' proxy.example.com ',
        '',
        '*',
        'https://bad.com',
        'path.example/x',
      ]),
      false,
      host,
    );
  }
  assert.equal(
    isLocalHostAuthority('proxy.example.com:443', [
      ' proxy.example.com ',
      '*',
      'https://bad.com',
    ]),
    true,
  );
});

test('typhoonProxy sends Vary/no-store on Host rejects and accepts allowlisted Origin', async () => {
  let calls = 0;
  const handler = mountProxy({
    fetchImpl: async () => {
      calls += 1;
      return makeRes({ activeStorms: [NHC_STORM] });
    },
  });
  // 1) 未配置白名单：Host 为回环但 Origin 为公网 → 403，带 Vary 和 no-store。
  const localHostNoWhitelist = makeReqRes();
  localHostNoWhitelist.req.headers.host = '127.0.0.1:4325';
  localHostNoWhitelist.req.headers.origin = 'https://flight.example.com';
  await handler(localHostNoWhitelist.req, localHostNoWhitelist.res);
  let snap = localHostNoWhitelist.snapshot();
  assert.equal(snap.statusCode, 403);
  assert.equal(snap.headers['cache-control'], 'no-store');
  assert.match(snap.headers.vary || '', /Host/);
  assert.match(snap.headers.vary || '', /Origin/);
  assert.match(snap.headers.vary || '', /Sec-Fetch-Site/);
  assert.equal(calls, 0);

  // 1b) R4-01：未配置白名单时，伪造 X-Forwarded-Host/Proto 与同源 Origin 必须 403。
  const forgedForwarded = makeReqRes();
  forgedForwarded.req.headers.host = '127.0.0.1:4325';
  forgedForwarded.req.headers.origin = 'https://attacker.example';
  forgedForwarded.req.headers['x-forwarded-host'] = 'attacker.example';
  forgedForwarded.req.headers['x-forwarded-proto'] = 'https';
  await handler(forgedForwarded.req, forgedForwarded.res);
  snap = forgedForwarded.snapshot();
  assert.equal(snap.statusCode, 403);
  assert.equal(snap.headers['cache-control'], 'no-store');
  assert.match(snap.headers.vary || '', /X-Forwarded-Host/);
  assert.match(snap.body, /X-Forwarded-Host is not allowed/);
  assert.equal(calls, 0);

  const prev = process.env.FLIGHTWEB_ALLOWED_HOSTS;
  process.env.FLIGHTWEB_ALLOWED_HOSTS =
    ' flight.example.com , * , https://bad.com ';
  try {
    // 2) Host 被改写为 127.0.0.1 且没有 X-Forwarded-Host：白名单 Origin 放行。
    const rewritten = makeReqRes();
    rewritten.req.headers.host = '127.0.0.1:4325';
    rewritten.req.headers.origin = 'https://flight.example.com';
    await handler(rewritten.req, rewritten.res);
    snap = rewritten.snapshot();
    assert.equal(snap.statusCode, 200);
    assert.equal(calls, 1);
    assert.match(snap.headers.vary || '', /Host/);
    assert.match(snap.headers.vary || '', /X-Forwarded-Host/);

    // 3) 同一白名单下，外来 Origin 仍必须 403。
    const evilOrigin = makeReqRes();
    evilOrigin.req.headers.host = '127.0.0.1:4325';
    evilOrigin.req.headers.origin = 'https://evil.example';
    await handler(evilOrigin.req, evilOrigin.res);
    assert.equal(evilOrigin.snapshot().statusCode, 403);
    assert.equal(calls, 1);

    // 4) 代理给出了不一致的 X-Forwarded-Host 时不能借白名单绕过。
    const mismatched = makeReqRes();
    mismatched.req.headers.host = '127.0.0.1:4325';
    mismatched.req.headers.origin = 'https://flight.example.com';
    mismatched.req.headers['x-forwarded-host'] = 'evil.example';
    mismatched.req.headers['x-forwarded-proto'] = 'https';
    await handler(mismatched.req, mismatched.res);
    assert.equal(mismatched.snapshot().statusCode, 403);
    assert.equal(calls, 1);

    // 4b) X-Forwarded-Host 为逗号链（含合法值开头）同样 403，不能被拆出首项放行。
    const chainXfh = makeReqRes();
    chainXfh.req.headers.host = '127.0.0.1:4325';
    chainXfh.req.headers.origin = 'https://flight.example.com';
    chainXfh.req.headers['x-forwarded-host'] = 'flight.example.com, evil.example';
    chainXfh.req.headers['x-forwarded-proto'] = 'https';
    await handler(chainXfh.req, chainXfh.res);
    assert.equal(chainXfh.snapshot().statusCode, 403);
    assert.equal(calls, 1);

    // 4c) 回环 Host 不信任 X-Forwarded-Proto：Origin 用 https 伪造同源也必须 403。
    const forgedProto = makeReqRes();
    forgedProto.req.headers.host = '127.0.0.1:4325';
    forgedProto.req.headers.origin = 'https://127.0.0.1:4325';
    forgedProto.req.headers['x-forwarded-proto'] = 'https';
    await handler(forgedProto.req, forgedProto.res);
    assert.equal(forgedProto.snapshot().statusCode, 403);
    assert.equal(calls, 1);

    // 5) 完整代理头正确时保持原有 200 路径。
    const proxied = makeReqRes();
    proxied.req.headers.host = '127.0.0.1:4325';
    proxied.req.headers.origin = 'https://flight.example.com';
    proxied.req.headers['x-forwarded-host'] = 'flight.example.com';
    proxied.req.headers['x-forwarded-proto'] = 'https';
    await handler(proxied.req, proxied.res);
    assert.equal(proxied.snapshot().statusCode, 200);
    // 第二次成功的同源请求命中 provider 缓存，不再打上游。
    assert.equal(calls, 1);
  } finally {
    if (prev === undefined) delete process.env.FLIGHTWEB_ALLOWED_HOSTS;
    else process.env.FLIGHTWEB_ALLOWED_HOSTS = prev;
  }
});

test('typhoonProxy rejects public Host (DNS rebinding) and honors allowlist', async () => {
  let calls = 0;
  const handler = mountProxy({
    fetchImpl: async () => {
      calls += 1;
      return makeRes({ activeStorms: [NHC_STORM] });
    },
  });
  const bad = makeReqRes({ method: 'GET' });
  bad.req.headers.host = 'evil.example:4325';
  bad.req.headers.origin = 'http://evil.example:4325';
  bad.req.headers['sec-fetch-site'] = 'same-origin';
  await handler(bad.req, bad.res);
  assert.equal(bad.snapshot().statusCode, 403);
  assert.match(bad.snapshot().body, /Host is not allowed/);
  assert.equal(calls, 0);

  const prev = process.env.FLIGHTWEB_ALLOWED_HOSTS;
  process.env.FLIGHTWEB_ALLOWED_HOSTS = 'flightweb.example.com';
  try {
    const good = makeReqRes({ method: 'GET' });
    good.req.headers.host = 'flightweb.example.com:4325';
    good.req.headers.origin = 'http://flightweb.example.com:4325';
    good.req.headers['sec-fetch-site'] = 'same-origin';
    await handler(good.req, good.res);
    assert.equal(good.snapshot().statusCode, 200);
    assert.equal(calls, 1);

    // 白名单公网 Host 保留时，X-Forwarded-Proto=https 才能与 https Origin 对齐。
    const httpsGood = makeReqRes({ method: 'GET' });
    httpsGood.req.headers.host = 'flightweb.example.com';
    httpsGood.req.headers.origin = 'https://flightweb.example.com';
    httpsGood.req.headers['x-forwarded-proto'] = 'https';
    httpsGood.req.headers['sec-fetch-site'] = 'same-origin';
    await handler(httpsGood.req, httpsGood.res);
    assert.equal(httpsGood.snapshot().statusCode, 200);
  } finally {
    if (prev === undefined) delete process.env.FLIGHTWEB_ALLOWED_HOSTS;
    else process.env.FLIGHTWEB_ALLOWED_HOSTS = prev;
  }
});

test('typhoon upstream fetch forbids redirects and non-JSON bodies', async () => {
  const seen = [];
  const redirectProvider = createTyphoons({
    now: () => BASE_MS,
    fetchImpl: async (_url, options) => {
      seen.push(options);
      return makeRes({ activeStorms: [NHC_STORM] });
    },
  });
  await redirectProvider.get();
  assert.equal(seen[0].redirect, 'error');

  const charsetProvider = createTyphoons({
    now: () => BASE_MS,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new globalThis.Headers({
        'content-type': 'Application/JSON; Charset=UTF-8',
      }),
      body: new globalThis.ReadableStream({
        start(controller) {
          controller.enqueue(
            new globalThis.TextEncoder().encode(
              JSON.stringify({ activeStorms: [NHC_STORM] }),
            ),
          );
          controller.close();
        },
      }),
    }),
  });
  const charset = await charsetProvider.get();
  assert.equal(charset.ok, true);
  assert.equal(charset.activeStorms.length, 1);

  let cancelled = false;
  const htmlProvider = createTyphoons({
    now: () => BASE_MS,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new globalThis.Headers({ 'content-type': 'text/html' }),
      body: {
        cancel() {
          cancelled = true;
          return Promise.resolve();
        },
      },
    }),
  });
  const html = await htmlProvider.get();
  assert.equal(html.ok, false);
  assert.equal(html.httpStatus, 502);
  assert.equal(html.error, 'upstream_error');
  assert.equal(cancelled, true);

  let failedCancelled = false;
  const failProvider = createTyphoons({
    now: () => BASE_MS,
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      headers: new globalThis.Headers({ 'content-type': 'application/json' }),
      body: {
        cancel() {
          failedCancelled = true;
          return Promise.resolve();
        },
      },
    }),
  });
  const failed = await failProvider.get();
  assert.equal(failed.ok, false);
  assert.equal(failedCancelled, true);
});

test('typhoonProxy cache is not bypassed by query strings', async () => {
  let calls = 0;
  const handler = mountProxy({
    now: () => BASE_MS,
    fetchImpl: async () => {
      calls += 1;
      return makeRes({ activeStorms: [NHC_STORM] });
    },
  });
  for (const q of ['?a=1', '?cacheBust=2', '?t=3']) {
    const rr = makeReqRes({ method: 'GET' });
    rr.req.url = `/api/typhoon${q}`;
    rr.req.originalUrl = `/api/typhoon${q}`;
    await handler(rr.req, rr.res);
    assert.equal(rr.snapshot().statusCode, 200);
  }
  assert.equal(calls, 1);
});

test('measureCirclePoints handles near-pole rings without collapsing longitudes', () => {
  const pts = measureCirclePoints(89.8, 0, 50_000, 72);
  assert.equal(pts.length, 73);
  for (const [lon, lat] of pts) {
    assert.ok(Number.isFinite(lon) && Number.isFinite(lat));
    assert.ok(lat > 89 && lat <= 90);
  }
  const lons = pts.map((p) => p[0]);
  assert.ok(Math.max(...lons) - Math.min(...lons) > 300);
  assert.equal(parseStormCoord(undefined, '12.5S', 'N', 'S'), -12.5);
  assert.equal(parseStormCoord(undefined, '140.2E', 'E', 'W'), 140.2);
  assert.equal(parseStormCoord(undefined, '12.5N', 'N', 'S'), 12.5);
  assert.equal(parseStormCoord(undefined, '12.5W', 'E', 'W'), -12.5);
});
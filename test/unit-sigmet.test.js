import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSigmet,
  normalizeSigmetFeeds,
  normalizeSigmetRow,
  sigmetProxy,
} from '../server/providers/weather/sigmet.js';
import { createApiProxyPlugins } from '../server/providers/index.js';

const FROM_SEC = Math.floor(Date.parse('2026-12-24T10:00:00.000Z') / 1000);
const TO_SEC = FROM_SEC + 3600;
const ORPHAN_SOURCE_RE = /^awc-(isigmet|airsigmet)$/;
const BOX = [
  { lon: 10, lat: 10 },
  { lon: 12, lat: 10 },
  { lon: 12, lat: 12 },
  { lon: 10, lat: 12 },
];
const ISIG_ROW = {
  icaoId: 'RJAA',
  hazard: 'VA',
  validTimeFrom: FROM_SEC,
  coords: BOX,
};
const AIR_ROW = {
  icaoId: 'KKCI',
  hazard: 'CONVECTIVE',
  validTimeFrom: FROM_SEC,
  coords: BOX,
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

function makeReqRes({
  method = 'GET',
  ip = '127.0.0.1',
  path = '/api/sigmet',
} = {}) {
  const req = {
    method,
    url: '/',
    originalUrl: path,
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
  const plugin = sigmetProxy(options);
  let handler = null;
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        if (path === '/api/sigmet') handler = fn;
      },
    },
  });
  assert.ok(handler);
  return handler;
}

function findHealthHandler() {
  const plugins = createApiProxyPlugins({ root: process.cwd() });
  let handler = null;
  for (const plugin of plugins) {
    plugin.configureServer?.({
      middlewares: {
        use(path, fn) {
          if (path === '/api/sources/health') handler = fn;
        },
      },
    });
  }
  assert.ok(handler, '/api/sources/health handler should be registered');
  return handler;
}

function findHealthEntry(health, capability, source) {
  return health.find(
    (entry) => entry?.capability === capability && entry?.source === source,
  );
}

function hasOrphanSource(entries) {
  return entries.some((item) => ORPHAN_SOURCE_RE.test(item?.source ?? ''));
}

test('normalizeSigmetRow maps hazard, dir fallbacks, and alt 0', () => {
  const dashFallback = normalizeSigmetRow('airsigmet', {
    icaoId: 'KKCI',
    hazard: 'CONVECTIVE',
    validTimeFrom: FROM_SEC,
    validTimeTo: null,
    altitudeLow1: 0,
    altitudeHi1: 35000,
    movementDir: '-',
    dir: 'W',
    coords: BOX,
  });
  assert.equal(dashFallback.item.hazard, 'CONVECTIVE');
  assert.equal(dashFallback.item.hazardGroup, 'TS');
  assert.equal(dashFallback.item.baseFt, 0);
  assert.equal(dashFallback.item.topFt, 35000);
  assert.equal(dashFallback.item.validTo, null);
  assert.equal(dashFallback.item.directionDeg, 270);
  assert.equal(dashFallback.item.dirRaw, 'W');

  const blankFallback = normalizeSigmetRow('airsigmet', {
    icaoId: 'KKCI',
    hazard: 'TURB',
    validTimeFrom: FROM_SEC,
    altitudeLow1: '   ',
    movementDir: '   ',
    dir: 'W',
    coords: BOX,
  });
  assert.equal(blankFallback.item.baseFt, null);
  assert.equal(blankFallback.item.directionDeg, 270);
  assert.equal(blankFallback.item.dirRaw, 'W');

  const zeroDir = normalizeSigmetRow('isigmet', {
    icaoId: 'RJAA',
    hazard: 'VA',
    validTimeFrom: FROM_SEC,
    movementDir: 0,
    coords: BOX,
  });
  assert.equal(zeroDir.item.dirRaw, '0');
  assert.equal(zeroDir.item.directionDeg, 0);

  const stnr = normalizeSigmetRow('isigmet', {
    icaoId: 'RJAA',
    hazard: 'ICE',
    validTimeFrom: FROM_SEC,
    movementDir: 'STNR',
    coords: BOX,
  });
  assert.equal(stnr.item.dirRaw, 'STNR');
  assert.equal(stnr.item.directionDeg, null);
});

test('normalizeSigmetRow validates nested rings and dateline', () => {
  const nested = normalizeSigmetRow('isigmet', {
    icaoId: 'RJAA',
    hazard: 'VA',
    validTimeFrom: FROM_SEC,
    coords: [
      [],
      [
        ['10', '10'],
        ['12', '10'],
        ['12', '12'],
      ],
    ],
  });
  assert.equal(nested.item.polygons.length, 1);
  assert.equal(nested.skippedRings, 1);
  assert.equal(nested.datelineSkipped, 0);

  const lonOut = normalizeSigmetRow('isigmet', {
    icaoId: 'RJAA',
    hazard: 'VA',
    validTimeFrom: FROM_SEC,
    coords: [
      [181, 10],
      [179, 10],
      [179, 12],
    ],
  });
  assert.equal(lonOut.item, null);
  assert.equal(lonOut.skippedRings, 1);
  assert.equal(lonOut.datelineSkipped, 1);

  const closingJump = normalizeSigmetRow('isigmet', {
    icaoId: 'RJAA',
    hazard: 'VA',
    validTimeFrom: FROM_SEC,
    coords: [
      [179, 10],
      [179, 12],
      [-179, 12],
    ],
  });
  assert.equal(closingJump.item, null);
  assert.equal(closingJump.skippedRings, 1);
  assert.equal(closingJump.datelineSkipped, 1);

  const twoPoint = normalizeSigmetRow('isigmet', {
    icaoId: 'RJAA',
    hazard: 'ICE',
    validTimeFrom: FROM_SEC,
    coords: [
      [10, 10],
      [11, 11],
    ],
  });
  assert.equal(twoPoint.item, null);
  assert.equal(twoPoint.skippedRings, 1);
  assert.equal(twoPoint.datelineSkipped, 0);

  const collinear = normalizeSigmetRow('isigmet', {
    icaoId: 'RJAA',
    hazard: 'TURB',
    validTimeFrom: FROM_SEC,
    coords: [
      [10, 10],
      [11, 11],
      [12, 12],
    ],
  });
  assert.equal(collinear.item, null);
  assert.equal(collinear.skippedRings, 1);
  assert.equal(collinear.datelineSkipped, 0);
});

test('normalizeSigmetRow parses live isigmet object-point shape', () => {
  const result = normalizeSigmetRow('isigmet', {
    icaoId: 'WAAA',
    firId: 'WAAF',
    seriesId: 'A01',
    hazard: 'VA',
    validTimeFrom: FROM_SEC,
    validTimeTo: TO_SEC,
    base: 0,
    top: 15000,
    movementDir: null,
    dir: 'NE',
    spd: '15',
    coords: [
      { lon: 118, lat: -5 },
      { lon: 120, lat: -5 },
      { lon: 120, lat: -3 },
      { lon: 118, lat: -3 },
    ],
  });
  assert.equal(result.skippedRings, 0);
  assert.equal(result.datelineSkipped, 0);
  assert.ok(result.item);
  assert.equal(result.item.baseFt, 0);
  assert.equal(result.item.topFt, 15000);
  assert.equal(result.item.directionDeg, 45);
  assert.equal(result.item.dirRaw, 'NE');
  assert.equal(result.item.speedKt, 15);
  assert.equal(result.item.polygons.length, 1);
  const ring = result.item.polygons[0];
  assert.equal(ring.length, 5);
  assert.deepEqual(ring[0], ring[ring.length - 1]);
});

test('normalizeSigmetRow parses live airsigmet and null dir', () => {
  const active = normalizeSigmetRow('airsigmet', {
    icaoId: 'KKCI',
    hazard: 'TURB',
    validTimeFrom: FROM_SEC,
    validTimeTo: TO_SEC,
    altitudeLow1: 25000,
    altitudeHi1: 42000,
    movementDir: 180,
    movementSpd: 0,
    coords: [
      { lon: -100, lat: 35 },
      { lon: -96, lat: 35 },
      { lon: -96, lat: 38 },
      { lon: -100, lat: 38 },
    ],
  });
  assert.ok(active.item);
  assert.equal(active.item.directionDeg, 180);
  assert.equal(active.item.dirRaw, '180');
  assert.equal(active.item.speedKt, 0);
  assert.equal(active.item.baseFt, 25000);
  assert.equal(active.item.topFt, 42000);
  assert.equal(active.item.polygons.length, 1);
  const ring = active.item.polygons[0];
  assert.equal(ring.length, 5);
  assert.deepEqual(ring[0], ring[ring.length - 1]);

  const dashDir = normalizeSigmetRow('airsigmet', {
    icaoId: 'KKCI',
    hazard: 'ICE',
    validTimeFrom: FROM_SEC,
    movementDir: '-',
    dir: '-',
    coords: BOX,
  });
  assert.equal(dashDir.item.directionDeg, null);
  assert.equal(dashDir.item.dirRaw, null);

  const nullDir = normalizeSigmetRow('airsigmet', {
    icaoId: 'KKCI',
    hazard: 'ICE',
    validTimeFrom: FROM_SEC,
    movementDir: null,
    dir: null,
    coords: BOX,
  });
  assert.equal(nullDir.item.directionDeg, null);
  assert.equal(nullDir.item.dirRaw, null);
});

test('normalizeSigmetFeeds sorts stably and suffixes duplicates', () => {
  const rowA = {
    icaoId: 'EDGG',
    firId: 'EDGG',
    seriesId: 'A1',
    hazard: 'TURB',
    validTimeFrom: FROM_SEC,
    validTimeTo: TO_SEC,
    base: 10000,
    top: 20000,
    coords: BOX,
  };
  const rowB = { ...rowA, base: 15000, top: 25000 };
  const feed = normalizeSigmetFeeds({ isigmet: [rowB, rowA], airsigmet: [] });
  assert.equal(feed.items.length, 2);
  assert.equal(feed.items[0].baseFt, 10000);
  assert.equal(feed.items[1].baseFt, 15000);
  assert.equal(feed.items[1].id, `${feed.items[0].id}:1`);
});

test('normalizeSigmetFeeds skips 1-point row and keeps 2 rings', () => {
  const onePoint = {
    icaoId: 'HUEN',
    seriesId: 'A01',
    hazard: 'TS',
    validTimeFrom: FROM_SEC,
    coords: [{ lon: 30.583, lat: 1.383 }],
  };
  const multiRing = {
    icaoId: 'RJAA',
    seriesId: 'B02',
    hazard: 'TURB',
    validTimeFrom: FROM_SEC,
    coords: [
      BOX,
      [
        { lon: 20, lat: 20 },
        { lon: 22, lat: 20 },
        { lon: 22, lat: 22 },
        { lon: 20, lat: 22 },
      ],
    ],
  };
  const feed = normalizeSigmetFeeds({
    isigmet: [onePoint, multiRing],
    airsigmet: [],
  });
  assert.equal(feed.totalUpstream, 2);
  assert.equal(feed.items.length, 1);
  assert.equal(feed.skipped, 1);
  assert.equal(feed.skippedRings, 1);
  assert.equal(feed.datelineSkipped, 0);
  assert.equal(feed.items[0].polygons.length, 2);
  for (const ring of feed.items[0].polygons) {
    assert.equal(ring.length, 5);
    assert.deepEqual(ring[0], ring[ring.length - 1]);
  }
});

test('createSigmet handles single-flight, partial, and stale', async () => {
  let clock = FROM_SEC * 1000;
  let calls = 0;
  let mode = 'both';
  const provider = createSigmet({
    now: () => clock,
    fetchImpl: async (url) => {
      calls += 1;
      const isIsig = url.includes('isigmet');
      if (mode === 'both') {
        return makeRes(isIsig ? [ISIG_ROW] : [AIR_ROW]);
      }
      if (mode === 'unusable') {
        const badIsig = {
          icaoId: 'RJAA',
          validTimeFrom: FROM_SEC,
          coords: [],
        };
        const badAir = {
          hazard: 'TURB',
          validTimeFrom: FROM_SEC,
          coords: BOX,
        };
        return makeRes(isIsig ? [badIsig] : [badAir]);
      }
      if (mode === 'partial') {
        if (isIsig) return makeRes([ISIG_ROW]);
        return makeRes({}, { ok: false, status: 502 });
      }
      if (mode === 'error_codes') {
        if (isIsig) {
          const err = new Error('timed out internal detail');
          err.name = 'AbortError';
          throw err;
        }
        return makeRes({ unexpected: true });
      }
      throw new Error('raw socket boom');
    },
  });

  // Single-flight: concurrent calls issue exactly 2 upstream fetches, not 4.
  const [a, b] = await Promise.all([provider.get(), provider.get()]);
  assert.equal(calls, 2);
  assert.equal(a.ok, true);
  assert.equal(b.items.length, 2);

  // Unusable shape (totalUpstream=2, items=0) must preserve lastGood as stale.
  clock += 121_000;
  mode = 'unusable';
  const staleShape = await provider.get();
  assert.equal(staleShape.ok, true);
  assert.equal(staleShape.stale, true);
  assert.equal(staleShape.partial, false);
  assert.equal(staleShape.items.length, 2);

  // Short error codes: timeout & invalid_shape; raw messages must not leak.
  clock += 31_000;
  mode = 'error_codes';
  const coded = await provider.get();
  assert.equal(coded.upstreams.isigmet.error, 'timeout');
  assert.equal(coded.upstreams.airsigmet.error, 'invalid_shape');
  assert.ok(!JSON.stringify(coded.upstreams).includes('internal detail'));

  // Partial failure: http_502, cached for 30s, then retried & recovered.
  clock += 31_000;
  mode = 'partial';
  const partial = await provider.get();
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.degraded, true);
  assert.equal(partial.error, 'partial_upstream_failure');
  assert.equal(partial.upstreams.airsigmet.error, 'http_502');
  const callsAtPartial = calls;

  clock += 15_000;
  await provider.get();
  assert.equal(calls, callsAtPartial);

  // Check /api/sources/health array has awc-sigmet and no orphan sub-sources.
  const healthHandler = findHealthHandler();
  const hrr = makeReqRes({ method: 'GET', path: '/api/sources/health' });
  await healthHandler(hrr.req, hrr.res);
  assert.equal(hrr.snapshot().statusCode, 200);
  const hBody = JSON.parse(hrr.snapshot().body);
  assert.ok(Array.isArray(hBody.health));
  const sigmetHealth = findHealthEntry(
    hBody.health,
    'aviation-hazards',
    'awc-sigmet',
  );
  assert.ok(sigmetHealth, 'awc-sigmet health entry should exist');
  assert.equal(sigmetHealth.ok, false);
  assert.match(sigmetHealth.lastError ?? '', /partial_upstream_failure/);
  assert.equal(hasOrphanSource(hBody.health), false);
  assert.ok(Array.isArray(hBody.metrics));
  assert.equal(hasOrphanSource(hBody.metrics), false);

  clock += 16_000;
  mode = 'both';
  const retried = await provider.get();
  assert.equal(retried.partial, false);
  assert.equal(retried.stale, false);
  assert.equal(calls, callsAtPartial + 2);

  // Stale TTL clamp at 895s after latest lastGood; raw socket error masked.
  const goodAt = clock;
  clock = goodAt + 895_000;
  mode = 'down';
  const staleEdge = await provider.get();
  assert.equal(staleEdge.ok, true);
  assert.equal(staleEdge.stale, true);
  assert.equal(staleEdge.upstreams.isigmet.error, 'upstream_error');
  assert.ok(!JSON.stringify(staleEdge.upstreams).includes('socket boom'));
  const callsAt895 = calls;

  clock = goodAt + 899_000;
  await provider.get();
  assert.equal(calls, callsAt895);

  clock = goodAt + 901_000;
  const expired = await provider.get();
  assert.equal(expired.ok, false);
  assert.equal(expired.error, 'unavailable');
  assert.equal(calls, callsAt895 + 2);
});

test('sigmetProxy enforces 405, 429, HEAD, and no-store headers', async () => {
  let clock = FROM_SEC * 1000;
  let mode = 'both';
  const handler = mountProxy({
    now: () => clock,
    fetchImpl: async (url) => {
      if (mode === 'down') return makeRes({}, { ok: false, status: 503 });
      const isIsig = url.includes('isigmet');
      if (mode === 'partial') {
        if (isIsig) return makeRes([ISIG_ROW]);
        return makeRes({}, { ok: false, status: 500 });
      }
      return makeRes(isIsig ? [ISIG_ROW] : [AIR_ROW]);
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
  assert.equal(okGet.snapshot().headers['x-source'], 'awc-sigmet');

  const head = makeReqRes({ method: 'HEAD' });
  await handler(head.req, head.res);
  assert.equal(head.snapshot().statusCode, 200);
  assert.equal(head.snapshot().body, '');

  clock += 121_000;
  mode = 'partial';
  const partialGet = makeReqRes({ method: 'GET', ip: '10.0.0.2' });
  await handler(partialGet.req, partialGet.res);
  assert.equal(partialGet.snapshot().statusCode, 200);
  assert.equal(partialGet.snapshot().headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(partialGet.snapshot().body).partial, true);

  clock += 31_000;
  mode = 'down';
  const staleGet = makeReqRes({ method: 'GET', ip: '10.0.0.3' });
  await handler(staleGet.req, staleGet.res);
  assert.equal(staleGet.snapshot().statusCode, 200);
  assert.equal(staleGet.snapshot().headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(staleGet.snapshot().body).stale, true);

  let last429 = null;
  for (let i = 0; i < 31; i += 1) {
    const rr = makeReqRes({ method: 'HEAD', ip: '10.0.0.8' });
    await handler(rr.req, rr.res);
    last429 = rr.snapshot();
  }
  assert.equal(last429.statusCode, 429);
  assert.equal(last429.headers['retry-after'], '10');
  assert.equal(last429.headers['cache-control'], 'no-store');
  assert.equal(last429.body, '');

  const unavailHandler = mountProxy({
    now: () => FROM_SEC * 1000,
    fetchImpl: async () => makeRes({}, { ok: false, status: 503 }),
  });
  const unavailGet = makeReqRes({ method: 'GET', ip: '10.0.0.4' });
  await unavailHandler(unavailGet.req, unavailGet.res);
  assert.equal(unavailGet.snapshot().statusCode, 200);
  assert.equal(unavailGet.snapshot().headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(unavailGet.snapshot().body).ok, false);
});

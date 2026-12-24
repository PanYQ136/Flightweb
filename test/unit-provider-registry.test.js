import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiProxyPlugins } from '../server/providers/index.js';
import {
  SOURCE_CATALOG,
  sourceCatalogSnapshot,
} from '../server/providers/common/source-catalog.js';
import { createEarthquakes } from '../server/providers/hazards/earthquakes.js';
import { createSigmet } from '../server/providers/weather/sigmet.js';

const ORPHAN_SOURCE_RE = /^awc-(isigmet|airsigmet)$/;

function makeRes(body) {
  const text = JSON.stringify(body);
  const headers = new globalThis.Headers({
    'content-type': 'application/json',
  });
  return {
    ok: true,
    status: 200,
    headers,
    body: new globalThis.ReadableStream({
      start(controller) {
        controller.enqueue(new globalThis.TextEncoder().encode(text));
        controller.close();
      },
    }),
  };
}

function makeReqRes(path) {
  const req = {
    method: 'GET',
    url: '/',
    originalUrl: path,
    headers: { host: 'localhost:5173', 'sec-fetch-site': 'same-origin' },
    socket: { remoteAddress: '127.0.0.1' },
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

function findHealthEntry(health, capability, source) {
  return health.find(
    (entry) => entry?.capability === capability && entry?.source === source,
  );
}

function hasOrphanSource(entries) {
  return entries.some((item) => ORPHAN_SOURCE_RE.test(item?.source ?? ''));
}

test('provider registry includes variflight and P1 providers', () => {
  const plugins = createApiProxyPlugins({ root: process.cwd() });
  assert.ok(Array.isArray(plugins));
  const hasVariflight = plugins.some(
    (p) => p.name === 'variflight-proxy' || /variflight/i.test(p.name),
  );
  assert.ok(hasVariflight, 'variflight plugin should remain registered');
  assert.ok(
    plugins.some((p) => p.name === 'usgs-earthquakes'),
    'usgs-earthquakes plugin should be registered',
  );
  assert.ok(
    plugins.some((p) => p.name === 'awc-sigmet'),
    'awc-sigmet plugin should be registered',
  );
  assert.ok(
    plugins.length >= 26,
    `expected at least 26 plugins, got ${plugins.length}`,
  );
});

test('source catalog registers P1 entries with 8-key schema', () => {
  const snap = sourceCatalogSnapshot();
  const counts = snap.counts ?? snap;
  assert.ok(counts.total >= 19, `expected total >= 19, got ${counts.total}`);
  assert.ok(counts.active >= 19, `active >= 19, got ${counts.active}`);
  assert.equal(counts.proxy, 2);

  const expectedKeys = [
    'access',
    'capability',
    'id',
    'label',
    'licence',
    'notes',
    'provider',
    'status',
  ];
  const quakes = SOURCE_CATALOG.find((e) => e.id === 'usgs-earthquakes');
  const sigmet = SOURCE_CATALOG.find((e) => e.id === 'awc-sigmet');
  assert.ok(quakes);
  assert.ok(sigmet);
  assert.deepEqual(Object.keys(quakes).sort(), expectedKeys);
  assert.deepEqual(Object.keys(sigmet).sort(), expectedKeys);
  assert.equal(quakes.access, 'direct');
  assert.equal(quakes.status, 'active');
  assert.equal(quakes.provider, 'server/providers/hazards/earthquakes.js');
  assert.equal(quakes.label, 'USGS Earthquakes (2.5+ / 24h)');
  assert.equal(quakes.licence, 'Public Domain (U.S. Geological Survey)');
  assert.equal(sigmet.access, 'direct');
  assert.equal(sigmet.status, 'active');
  assert.equal(sigmet.provider, 'server/providers/weather/sigmet.js');
  assert.equal(sigmet.label, 'AWC SIGMET (Intl + CONUS)');
  assert.equal(
    sigmet.licence,
    'Public Domain (NOAA / Aviation Weather Center)',
  );
});

test('/api/sources/health exposes P1 health without orphans', async () => {
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const fromSec = Math.floor(nowMs / 1000);
  const quakePayload = {
    features: [
      {
        type: 'Feature',
        id: 'reg_q1',
        properties: {
          mag: 4.5,
          place: 'Test',
          time: nowMs - 1_000,
          updated: nowMs,
          tsunami: 0,
        },
        geometry: { type: 'Point', coordinates: [120, 24, 10] },
      },
    ],
  };
  const sigmetPayload = [
    {
      icaoId: 'RJAA',
      hazard: 'VA',
      validTimeFrom: fromSec,
      coords: [
        [10, 10],
        [12, 10],
        [12, 12],
      ],
    },
  ];
  const quakes = createEarthquakes({
    now: () => nowMs,
    fetchImpl: async () => makeRes(quakePayload),
  });
  const sigmet = createSigmet({
    now: () => nowMs,
    fetchImpl: async () => makeRes(sigmetPayload),
  });

  await quakes.get();
  await sigmet.get();

  const plugins = createApiProxyPlugins({ root: process.cwd() });
  let healthHandler = null;
  for (const plugin of plugins) {
    plugin.configureServer?.({
      middlewares: {
        use(path, fn) {
          if (path === '/api/sources/health') healthHandler = fn;
        },
      },
    });
  }
  assert.ok(healthHandler);

  const rr = makeReqRes('/api/sources/health');
  await healthHandler(rr.req, rr.res);
  assert.equal(rr.snapshot().statusCode, 200);
  const payload = JSON.parse(rr.snapshot().body);
  assert.ok(Array.isArray(payload.health));
  const quakeHealth = findHealthEntry(
    payload.health,
    'earthquakes',
    'usgs-earthquakes',
  );
  const sigmetHealth = findHealthEntry(
    payload.health,
    'aviation-hazards',
    'awc-sigmet',
  );
  assert.ok(quakeHealth, 'usgs-earthquakes health entry should exist');
  assert.equal(quakeHealth.ok, true);
  assert.ok(sigmetHealth, 'awc-sigmet health entry should exist');
  assert.equal(sigmetHealth.ok, true);
  assert.equal(hasOrphanSource(payload.health), false);

  // P1 providers only call reportSourceResult (health), not runSourceChain (metrics).
  assert.ok(Array.isArray(payload.metrics));
  assert.equal(hasOrphanSource(payload.metrics), false);
});

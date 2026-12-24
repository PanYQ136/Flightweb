import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEarthquakes,
  earthquakesProxy,
  normalizeEarthquakeFeature,
  normalizeEarthquakeFeed,
} from '../server/providers/hazards/earthquakes.js';

const BASE_MS = Date.parse('2026-12-24T12:00:00.000Z');

function makeFeature(overrides = {}) {
  const {
    id = 'us7000abcd',
    props = {},
    coords = [120.5, 24.3, 12.4],
  } = overrides;
  return {
    type: 'Feature',
    id,
    properties: {
      mag: 4.2,
      place: '10 km E of Testville',
      time: BASE_MS - 60_000,
      updated: BASE_MS,
      tsunami: 0,
      alert: null,
      sig: 271,
      type: 'earthquake',
      ...props,
    },
    geometry: {
      type: 'Point',
      coordinates: coords,
    },
  };
}

function makeRes(body, { ok = true, status = 200 } = {}) {
  const text = JSON.stringify(body);
  const headers = new globalThis.Headers({
    'content-type': 'application/geo+json',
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
    originalUrl: '/api/earthquakes',
    headers: { host: 'localhost:5173', 'sec-fetch-site': 'same-origin' },
    socket: { remoteAddress: ip },
    resume() {},
  };
  let statusCode = 0;
  let headers = {};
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
  const plugin = earthquakesProxy(options);
  let handler = null;
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        if (path === '/api/earthquakes') handler = fn;
      },
    },
  });
  assert.ok(handler);
  return handler;
}

test('normalizeEarthquakeFeature projects whitelist and nulls', () => {
  const missingDepth = normalizeEarthquakeFeature(
    makeFeature({
      id: '',
      props: {
        code: 'fallback1',
        mag: null,
        updated: null,
        alert: 'YELLOW',
        tsunami: 1,
      },
      coords: [139.7, 35.6],
    }),
  );
  assert.deepEqual(Object.keys(missingDepth).sort(), [
    'alert',
    'depthKm',
    'id',
    'lat',
    'lon',
    'mag',
    'place',
    'sig',
    'time',
    'tsunami',
    'type',
    'updated',
  ]);
  assert.equal(missingDepth.id, 'fallback1');
  assert.equal(missingDepth.mag, null);
  assert.equal(missingDepth.depthKm, null);
  assert.equal(missingDepth.updated, null);
  assert.equal(missingDepth.alert, 'yellow');
  assert.equal(missingDepth.tsunami, 1);

  const zeroDepth = normalizeEarthquakeFeature(
    makeFeature({
      coords: [120, 24, 0],
      props: { mag: '   ', updated: 1e20 },
    }),
  );
  assert.equal(zeroDepth.depthKm, 0);
  assert.equal(zeroDepth.mag, null);
  assert.equal(zeroDepth.updated, null);

  const zeroUpdated = normalizeEarthquakeFeature(
    makeFeature({ props: { updated: 0 } }),
  );
  assert.equal(zeroUpdated.updated, null);
});

test('normalizeEarthquakeFeature rejects bad coords and time', () => {
  assert.equal(
    normalizeEarthquakeFeature(makeFeature({ coords: [181, 0, 5] })),
    null,
  );
  assert.equal(
    normalizeEarthquakeFeature(makeFeature({ coords: [0, 91, 5] })),
    null,
  );
  assert.equal(
    normalizeEarthquakeFeature(makeFeature({ props: { time: 0 } })),
    null,
  );
  assert.equal(
    normalizeEarthquakeFeature(makeFeature({ props: { time: -1000 } })),
    null,
  );
  assert.equal(
    normalizeEarthquakeFeature(makeFeature({ props: { time: 1e20 } })),
    null,
  );
});

test('normalizeEarthquakeFeed ranks priority and ignores green', () => {
  const features = [
    makeFeature({ id: 'm3', props: { mag: 3.1, time: BASE_MS - 1_000 } }),
    makeFeature({ id: 'm5', props: { mag: 5.2, time: BASE_MS - 50_000 } }),
    makeFeature({
      id: 'tsu',
      props: { mag: 4.8, tsunami: 1, time: BASE_MS - 90_000 },
    }),
    makeFeature({
      id: 'red',
      props: { mag: 4.1, alert: 'red', time: BASE_MS - 80_000 },
    }),
    makeFeature({
      id: 'orange',
      props: { mag: 4.9, alert: 'orange', time: BASE_MS - 40_000 },
    }),
    makeFeature({
      id: 'yellow',
      props: { mag: 4.9, alert: 'yellow', time: BASE_MS - 30_000 },
    }),
    makeFeature({
      id: 'green',
      props: { mag: 3.5, alert: 'green', time: BASE_MS - 2_000 },
    }),
    makeFeature({
      id: 'm_null_a',
      props: { mag: null, time: BASE_MS - 70_000 },
    }),
    makeFeature({
      id: 'm_null_b',
      props: { mag: null, time: BASE_MS - 60_000 },
    }),
  ];

  const topTwo = normalizeEarthquakeFeed({ features }, { maxItems: 2 });
  assert.equal(topTwo.truncated, true);
  assert.equal(topTwo.preserved, 2);
  // Priority picks {tsu, red}; final output is sorted by time descending.
  assert.deepEqual(
    topTwo.items.map((x) => x.id),
    ['red', 'tsu'],
  );

  // Full feed: only tsu, red, orange, yellow, m5 are priority (5 total); green is NOT.
  const all = normalizeEarthquakeFeed({ features }, { maxItems: 20 });
  assert.equal(all.preserved, 5);
  assert.equal(all.truncated, false);
  for (const item of all.items) {
    assert.ok(item.mag === null || !Number.isNaN(item.mag));
  }
  const nullIds = all.items
    .filter((x) => x.id.startsWith('m_null'))
    .map((x) => x.id);
  assert.deepEqual(nullIds, ['m_null_b', 'm_null_a']);

  // Priority tie-breaking when two tsunami events both have mag: null.
  const dualNullPriority = normalizeEarthquakeFeed(
    {
      features: [
        makeFeature({
          id: 'pn_old',
          props: { mag: null, tsunami: 1, time: BASE_MS - 20_000 },
        }),
        makeFeature({
          id: 'pn_new',
          props: { mag: null, tsunami: 1, time: BASE_MS - 10_000 },
        }),
      ],
    },
    { maxItems: 1 },
  );
  assert.deepEqual(
    dualNullPriority.items.map((x) => x.id),
    ['pn_new'],
  );
});

test('normalizeEarthquakeFeed keeps M4.6 tsunami over 200 M5', () => {
  const features = [];
  for (let i = 0; i < 200; i += 1) {
    features.push(
      makeFeature({
        id: `m5_${i}`,
        props: { mag: 5.0, time: BASE_MS - i * 1_000 },
      }),
    );
  }
  features.push(
    makeFeature({
      id: 'tsu_46',
      props: { mag: 4.6, tsunami: 1, time: BASE_MS - 500_000 },
    }),
  );
  const feed = normalizeEarthquakeFeed({ features });
  assert.equal(feed.truncated, true);
  assert.equal(feed.preserved, 200);
  assert.equal(feed.items.length, 200);
  assert.ok(feed.items.some((x) => x.id === 'tsu_46'));
});

test('createEarthquakes handles single-flight and stale', async () => {
  let clock = BASE_MS;
  let calls = 0;
  let mode = 'ok';
  const provider = createEarthquakes({
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      if (mode === 'ok') {
        return makeRes({ features: [makeFeature({ id: 'ok1' })] });
      }
      if (mode === 'empty') {
        return makeRes({ features: [] });
      }
      if (mode === 'invalid_items') {
        return makeRes({
          features: [makeFeature({ id: 'bad', coords: [999, 0, 1] })],
        });
      }
      return makeRes({}, { ok: false, status: 503 });
    },
  });

  const [a, b] = await Promise.all([provider.get(), provider.get()]);
  assert.equal(calls, 1);
  assert.equal(a.ok, true);
  assert.equal(b.items[0].id, 'ok1');

  // Empty features must not overwrite lastGood.
  clock = BASE_MS + 121_000;
  mode = 'empty';
  const staleEmpty = await provider.get();
  assert.equal(staleEmpty.ok, true);
  assert.equal(staleEmpty.stale, true);
  assert.equal(staleEmpty.degraded, true);
  assert.equal(staleEmpty.error, 'upstream_unavailable');
  assert.equal(staleEmpty.items[0].id, 'ok1');

  // totalUpstream > 0 && totalValid === 0 must not overwrite lastGood.
  clock = BASE_MS + 152_000;
  mode = 'invalid_items';
  const staleInvalid = await provider.get();
  assert.equal(staleInvalid.ok, true);
  assert.equal(staleInvalid.stale, true);
  assert.equal(staleInvalid.items[0].id, 'ok1');

  // 895s after lastGood: stale window has 5s left -> TTL clamped to 5s (not 30s).
  clock = BASE_MS + 895_000;
  mode = 'error';
  const staleEdge = await provider.get();
  assert.equal(staleEdge.ok, true);
  assert.equal(staleEdge.stale, true);
  const callsAt895 = calls;

  // 899s: still hits clamped 5s cache.
  clock = BASE_MS + 899_000;
  await provider.get();
  assert.equal(calls, callsAt895);

  // 901s: clamped TTL expired and stale window expired -> fetches & returns unavailable.
  clock = BASE_MS + 901_000;
  const goneAt901 = await provider.get();
  assert.equal(goneAt901.ok, false);
  assert.equal(goneAt901.stale, false);
  assert.equal(goneAt901.error, 'unavailable');
  assert.equal(goneAt901.truncated, false);
  assert.deepEqual(goneAt901.items, []);
  const callsAt901 = calls;
  assert.equal(callsAt901, callsAt895 + 1);

  // 920s: still within 30s negative cache, still unavailable, no extra fetch.
  clock = BASE_MS + 920_000;
  const goneAt920 = await provider.get();
  assert.equal(goneAt920.ok, false);
  assert.equal(goneAt920.error, 'unavailable');
  assert.equal(calls, callsAt901);

  // 932s: 30s negative cache expired -> retries upstream and recovers.
  clock = BASE_MS + 932_000;
  mode = 'ok';
  const recovered = await provider.get();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.stale, false);
  assert.equal(calls, callsAt901 + 1);
});

test('earthquakesProxy enforces 405, 429, HEAD, and no-store', async () => {
  let clock = BASE_MS;
  let mode = 'ok';
  const handler = mountProxy({
    now: () => clock,
    fetchImpl: async () =>
      mode === 'ok'
        ? makeRes({ features: [makeFeature({ id: 'h1' })] })
        : makeRes({}, { ok: false, status: 500 }),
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
  assert.equal(okGet.snapshot().headers['x-source'], 'usgs-earthquakes');

  const okHead = makeReqRes({ method: 'HEAD' });
  await handler(okHead.req, okHead.res);
  assert.equal(okHead.snapshot().statusCode, 200);
  assert.equal(okHead.snapshot().body, '');

  clock += 130_000;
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
  assert.equal(unavail.snapshot().statusCode, 200);
  assert.equal(unavail.snapshot().headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(unavail.snapshot().body).ok, false);
});

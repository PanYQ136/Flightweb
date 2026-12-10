import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { trackBackfillProxies } from '../server/providers/aircraft/tracks.js';
import { adsbFiProxy } from '../server/providers/aircraft/adsbfi.js';
import { gibsImageryProxy } from '../server/providers/imagery/gibs.js';
import { createEnrichmentQueue } from '../src/layers/flights/state/enrichmentQueue.js';
import {
  createApplicationRequestServices,
  SERVICE_JSON_MAX_BYTES,
} from '../src/services/requests.js';
import {
  loadRegistrationIndex,
  REG_INDEX_MAX_BYTES,
} from '../src/layers/flights/assets/fsltlNearExtra.js';
import { installAppPageLifecycle } from '../src/app/createFlightsApp/lifecycle.js';
import { tn } from '../src/i18n/index.js';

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

test('1. tracks.js waiter ref-counting: A disconnects while B stays connected -> B succeeds, upstream not aborted', async () => {
  let upstreamAborted = false;
  let resolveFetch;
  let fetchCalls = 0;
  const server = makeFakeServer();
  const plugin = trackBackfillProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: (_url, { signal }) => {
      fetchCalls += 1;
      signal.addEventListener('abort', () => {
        upstreamAborted = true;
      });
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    },
  });
  plugin.configureServer(server);
  const handler = server.get('/api/flights/track');

  const reqA = {
    method: 'GET',
    url: '/api/flights/track?icao24=abc123',
    headers: { host: 'localhost:4325' },
  };
  const resA = makeMockRes();
  const reqB = {
    method: 'GET',
    url: '/api/flights/track?icao24=abc123',
    headers: { host: 'localhost:4325' },
  };
  const resB = makeMockRes();

  const pA = handler(reqA, resA);
  const pB = handler(reqB, resB);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(fetchCalls, 1);
  resA.emit('close');
  await pA;
  assert.equal(resA.writableEnded, false);
  assert.equal(upstreamAborted, false);

  const body = JSON.stringify({
    icao24: 'abc123',
    path: [
      [1000, 1.0, 103.0, 1000, 90, 0],
      [1060, 1.1, 103.1, 1100, 90, 0],
    ],
  });
  resolveFetch(new globalThis.Response(body, { status: 200 }));
  await pB;
  assert.equal(resB.statusCode, 200);
  assert.equal(resB.writableEnded, true);
});

test('2. enrichmentQueue.reset() settles all dropped queued jobs safely', () => {
  const q = createEnrichmentQueue({ ambientBudget: 10 });
  let settled = 0;
  q.queue.push(
    {
      key: 'r:ABC123',
      onSettled: () => {
        settled += 1;
      },
    },
    {
      key: 'r:THROW1',
      onSettled: () => {
        throw new Error('cleanup failure');
      },
    },
  );
  assert.doesNotThrow(() => q.reset());
  assert.equal(settled, 1);
  assert.equal(q.queue.length, 0);
});

test('3. tracks.js readCappedResponseText read/timeout error falls back instead of throwing 502 directly', async () => {
  const server = makeFakeServer();
  const plugin = trackBackfillProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new globalThis.Headers({}),
      body: {
        getReader() {
          return {
            async read() {
              throw new DOMException('Stream timeout', 'TimeoutError');
            },
            releaseLock() {},
            async cancel() {},
          };
        },
      },
    }),
  });
  plugin.configureServer(server);
  const handler = server.get('/api/flights/track');
  const req = {
    method: 'GET',
    url: '/api/flights/track?icao24=dead01',
    headers: { host: 'localhost:4325' },
  };
  const res = makeMockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 502);
  assert.match(String(res.body), /OpenSky track fetch failed/);
});

test('4. requests.js caps oversized JSON responses at SERVICE_JSON_MAX_BYTES while preserving minimal mocks', async () => {
  let call = 0;
  const services = createApplicationRequestServices({
    endpoints: { summary: '/api/summary' },
    fetchImpl: async () => {
      call += 1;
      if (call === 2) {
        return new globalThis.Response('{"ok":true}', {
          status: 200,
          headers: { 'content-length': String(SERVICE_JSON_MAX_BYTES + 1) },
        });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const minimal = await services.summary.summarize({ q: 1 });
  assert.deepEqual(minimal.data, { ok: true });

  const oversized = await services.summary.summarize({ q: 2 });
  assert.equal(oversized.data, null);
});

test('5. fsltlNearExtra loadRegistrationIndex enforces REG_INDEX_MAX_BYTES and allows retry on failure', async () => {
  const prevFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new globalThis.Response('{}', {
          status: 200,
          headers: { 'content-length': String(REG_INDEX_MAX_BYTES + 1) },
        });
      }
      return new globalThis.Response(
        JSON.stringify({ regs: { N12345: ['UAL', 'B738'] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const first = await loadRegistrationIndex();
    assert.equal(first, null);
    const second = await loadRegistrationIndex();
    assert.ok(second?.regs?.N12345);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('6. lifecycle dispose calls onLayerDestroy', () => {
  const cleanups = [];
  const prevWin = globalThis.window;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    let destroyed = 0;
    installAppPageLifecycle({
      ctx: { controller: new AbortController(), mode: 'demo', feed: 'demo' },
      flights: { destroy() {} },
      viewer: {},
      statusBar: {
        onChipClick: () => () => {},
        onBannerClick: () => () => {},
        dispose() {},
      },
      detailCard: { setOnClose() {} },
      pageLifecycle: {
        disposed: false,
        add(fn) {
          cleanups.push(fn);
        },
        dispose() {
          for (const fn of cleanups) fn();
        },
      },
      readout: { renderReadout() {} },
      polling: {
        pump: async () => true,
        ensureTimer() {},
        stopTimer() {},
        startRealtime() {},
        stopRealtime() {},
      },
      switching: { switchSource: async () => true, toggleMode: async () => true },
      onLayerDestroy: () => {
        destroyed += 1;
      },
    });
    for (const fn of cleanups) fn();
    assert.equal(destroyed, 1);
  } finally {
    globalThis.window = prevWin;
  }
});

test('7. HEAD error branches omit response body across proxies', async () => {
  const server = makeFakeServer();
  adsbFiProxy().configureServer(server);
  gibsImageryProxy().configureServer(server);

  const fiHandler = server.get('/api/adsbfi/flights');
  const fiRes = makeMockRes();
  await fiHandler(
    { method: 'HEAD', url: '/?bad=1', headers: { host: 'localhost:4325' } },
    fiRes,
    () => {},
  );
  assert.equal(fiRes.statusCode, 400);
  assert.equal(fiRes.body, null);

  const gibsHandler = server.get('/api/imagery/gibs');
  const gibsRes = makeMockRes();
  await gibsHandler(
    { method: 'HEAD', url: '/bad-tile', headers: { host: 'localhost:4325' } },
    gibsRes,
  );
  assert.equal(gibsRes.statusCode, 400);
  assert.equal(gibsRes.body, null);
});

test('8. i18n tn() handles null/null safely without affecting unknown key interpolation', () => {
  assert.equal(tn(1, null, null), '');
  assert.equal(tn(2, null, null), '');
  assert.equal(tn(2, '{count} plane {missing}', '{count} planes {missing}'), '2 planes {missing}');
});

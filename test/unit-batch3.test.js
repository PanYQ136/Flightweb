import test from 'node:test';
import assert from 'node:assert/strict';
import { trackBackfillProxies } from '../server/providers/aircraft/tracks.js';
import { openSkySourceIsStale } from '../server/providers/aircraft/opensky.js';
import { shouldBackoffModelFailure } from '../src/layers/flights/modelSpec.js';

function captureTrackHandler(options) {
  let handler = null;
  const plugin = trackBackfillProxies(options);
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        if (path === '/api/flights/track') handler = fn;
      },
    },
  });
  return handler;
}

function makeResponse() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: '',
    ended: false,
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = String(value);
    },
    end(chunk = '') {
      this.body = String(chunk);
      this.ended = true;
    },
  };
}

const request = {
  url: '/api/flights/track?icao24=abc123',
  headers: { host: '127.0.0.1:4325' },
  socket: { remoteAddress: '127.0.0.1' },
};

test('P1-5: token and track upstream share one 8s deadline', async () => {
  let tokenSignal = null;
  const trackSignals = [];
  const handler = captureTrackHandler({
    tokenProvider: async ({ signal }) => {
      tokenSignal = signal;
      return 'test-token';
    },
    fetchImpl: async (url, options) => {
      trackSignals.push(options.signal);
      return new globalThis.Response(
        JSON.stringify({ icao24: 'abc123', path: [] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    },
  });
  const res = makeResponse();
  await handler(request, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /abc123/);
  assert.ok(tokenSignal instanceof AbortSignal);
  assert.equal(trackSignals.length, 1);
  // Ref-counted single-flight must not bind the shared upstream fetch to one
  // client's disconnect signal; both still expire on the same absolute deadline.
  assert.ok(trackSignals[0] instanceof AbortSignal);
  assert.notEqual(trackSignals[0], tokenSignal);
});

test('P1-5: the shared budget aborts a hanging track fetch', async () => {
  const started = Date.now();
  // AbortSignal.timeout's timer is unref'd in Node; hold the loop open so the
  // 30ms abort can actually fire before the test runner exits.
  const keepAlive = setTimeout(() => {}, 100);
  const handler = captureTrackHandler({
    tokenProvider: async () => null,
    trackTimeoutMs: 30,
    fetchImpl: (url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
  });
  const res = makeResponse();
  await handler(request, res);
  clearTimeout(keepAlive);
  assert.equal(res.statusCode, 502);
  // The contract is "30 ms timeout, not the 8 s shared budget". Windows CI has
  // measured 650 ms for this abort under load; 2 s still fails a real 8 s
  // regression while keeping the wall-clock assertion stable.
  assert.ok(Date.now() - started < 2000);
});

test('P1-7: missing livery demotes without entering model backoff', () => {
  assert.equal(
    shouldBackoffModelFailure({ livery: true, baseUrl: '/models/a320.glb' }),
    false,
  );
  assert.equal(
    shouldBackoffModelFailure({ livery: false, baseUrl: '/models/a320.glb' }),
    true,
  );
  assert.equal(shouldBackoffModelFailure(null), true);
});

test('P2-4: source staleness is judged at the supplied current time', () => {
  const source = 1_000_000;
  assert.equal(openSkySourceIsStale(source, source + 119_000), false);
  assert.equal(openSkySourceIsStale(source, source + 121_000), true);
  assert.equal(openSkySourceIsStale(Number.NaN, source + 121_000), false);
});

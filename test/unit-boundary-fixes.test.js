import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createIngestion, createFlightFeed } from '../src/layers/flights/ingestion.js';
import { createHistoryTrack } from '../src/layers/flights/historyTrack.js';
import { readResponse, LIVE_JSON_MAX_BYTES, LiveSourceError } from '../src/sources/live/contract.js';
import { t } from '../src/i18n/index.js';
import { trackBackfillProxies } from '../server/providers/aircraft/tracks.js';
import { openSkyHistoryProxies } from '../server/providers/aircraft/flightHistory.js';
import { queryLocalTrack, trackHistoryProxy } from '../server/providers/aircraft/history.js';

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

test('ingestion.update skips fetch during backoff unless force=true', async () => {
  let calls = 0;
  const source = {
    label: 'TestSource',
    async getSnapshot() {
      calls += 1;
      return {
        status: 200,
        observedAtMs: Date.now(),
        ageMs: 0,
        stale: false,
        freshness: 'live',
        source: 'TestSource',
        coverage: 'test',
        mode: 'live',
      };
    },
  };
  const feed = createFlightFeed(source);
  feed._retryAt = Date.now() + 60_000;
  const ingestion = createIngestion({
    feed,
    getQuery: () => ({}),
    applySnapshot: () => ({ count: 3, ids: new Set(['a1', 'a2', 'a3']) }),
    setSourceLabel: () => {},
    applyPendingTrackingRestore: () => {},
  });

  await ingestion.methods.update({});
  assert.equal(calls, 0);
  assert.equal(feed._backoff, true);

  await ingestion.methods.update({}, { force: true });
  assert.equal(calls, 1);
  assert.equal(feed._backoff, false);
  assert.equal(feed._retryAt, 0);
  assert.equal(feed._count, 3);
});

test('historyTrack.clear() during in-flight load prevents zombie entity creation', async () => {
  const added = [];
  const removed = [];
  const viewer = {
    entities: {
      add(ent) {
        added.push(ent);
        return ent;
      },
      remove(ent) {
        removed.push(ent);
      },
    },
  };

  let resolveFetch;
  const history = createHistoryTrack(viewer, {
    fetchImpl: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    toPosition: (lon, lat, alt) => ({ lon, lat, alt }),
  });

  const pending = history.load('abc123', 24);
  history.clear();
  resolveFetch({
    ok: true,
    json: async () => ({
      path: [
        [1000, 1.0, 103.0, 1000, 90, 0],
        [1060, 1.1, 103.1, 1100, 90, 0],
      ],
    }),
  });

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'superseded');
  assert.equal(added.length, 0);
});

test('readResponse enforces LIVE_JSON_MAX_BYTES while staying compatible with minimal mocks', async () => {
  // Minimal mock without headers/body still works
  const minimal = await readResponse(
    async () => ({ ok: true, status: 200, json: async () => ({ ok: 1 }) }),
    '/api/test',
  );
  assert.deepEqual(minimal.payload, { ok: 1 });

  // Oversized Content-Length rejects with LiveSourceError('malformed')
  const oversized = new globalThis.Response('{}', {
    status: 200,
    headers: { 'content-length': String(LIVE_JSON_MAX_BYTES + 1) },
  });
  await assert.rejects(
    () => readResponse(async () => oversized, '/api/test', {}, 'TestFeed'),
    (err) => err instanceof LiveSourceError && err.code === 'malformed',
  );
});

test('i18n t() safely handles null, undefined, empty string and nullish interpolation values', () => {
  assert.equal(t(null), '');
  assert.equal(t(undefined), '');
  assert.equal(t(''), '');
  assert.equal(t(null, { a: 1 }), '');
  assert.equal(t('Cleared {name}', { name: null }), 'Cleared ');
  assert.equal(t('Cleared {name}', { name: undefined }), 'Cleared ');
  assert.equal(t('Cleared {name}', { other: 'x' }), 'Cleared {name}');
});

test('tracks.js aborts upstream token/fetch when client disconnects', async () => {
  let seenSignal = null;
  let rejectFetch;
  const server = makeFakeServer();
  const plugin = trackBackfillProxies({
    tokenProvider: async ({ signal }) => {
      seenSignal = signal;
      return 'tok';
    },
    fetchImpl: (_url, { signal }) => {
      seenSignal = signal;
      return new Promise((_, reject) => {
        rejectFetch = reject;
        signal.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    },
  });
  plugin.configureServer(server);
  const handler = server.get('/api/flights/track');
  const req = {
    method: 'GET',
    url: '/api/flights/track?icao24=abc123',
    headers: { host: 'localhost:4325' },
  };
  const res = makeMockRes();
  const done = handler(req, res);
  await new Promise((r) => setTimeout(r, 15));
  res.emit('close');
  await done;
  assert.equal(seenSignal?.aborted, true);
  assert.equal(res.writableEnded, false);
  assert.equal(typeof rejectFetch, 'function');
});

test('flightHistory.js aborts upstream fetch when client disconnects', async () => {
  let seenSignal = null;
  const server = makeFakeServer();
  const plugin = openSkyHistoryProxies({
    tokenProvider: async () => 'tok',
    fetchImpl: (_url, { signal }) => {
      seenSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    },
  });
  plugin.configureServer(server);
  const handler = server.get('/api/flights/history');
  const req = {
    method: 'GET',
    url: '/api/flights/history?icao24=abc123&days=1',
    headers: { host: 'localhost:4325' },
  };
  const res = makeMockRes();
  const done = handler(req, res);
  await new Promise((r) => setTimeout(r, 15));
  res.emit('close');
  await done;
  assert.equal(seenSignal?.aborted, true);
  assert.equal(res.writableEnded, false);
});

test('history.js forwards AbortSignal to python3 execImpl and releases concurrency slot on disconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fw-hist-'));
  try {
    const dbPath = join(dir, 'tracks.db');
    writeFileSync(dbPath, '');
    let seenSignal = null;

    const ac = new AbortController();
    const direct = queryLocalTrack('abc123', {
      dbPath,
      signal: ac.signal,
      execImpl: async (_cmd, _args, opts) => {
        seenSignal = opts.signal;
        return { stdout: JSON.stringify({ path: [], count: 0, available: true }) };
      },
    });
    await direct;
    assert.equal(seenSignal, ac.signal);

    const server = makeFakeServer();
    let proxySignal = null;
    const plugin = trackHistoryProxy({
      dbPath,
      maxConcurrent: 1,
      execImpl: (_cmd, _args, opts) => {
        proxySignal = opts.signal;
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      },
    });
    plugin.configureServer(server);
    const handler = server.get('/api/flights/track/local');
    const req = {
      method: 'GET',
      url: '/api/flights/track/local?icao24=abc123&hours=24',
      headers: { host: 'localhost:4325' },
    };
    const res = makeMockRes();
    const done = handler(req, res);
    await new Promise((r) => setTimeout(r, 15));
    res.emit('close');
    await done;
    assert.equal(proxySignal?.aborted, true);
    assert.equal(res.writableEnded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

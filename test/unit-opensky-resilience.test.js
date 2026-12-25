import test from 'node:test';
import assert from 'node:assert/strict';
import { openSkyProxy } from '../server/providers/aircraft/opensky.js';
import { createFlightSource } from '../src/sources/live/standalone.js';

let handler;
openSkyProxy().configureServer({
  middlewares: {
    use(path, fn) {
      if (path === '/api/flights') handler = fn;
    },
  },
});

function reply(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return 'application/json';
        return null;
      },
    },
    text: async () =>
      typeof payload === 'string' ? payload : JSON.stringify(payload),
  };
}

function openSkyPayload() {
  return { time: Math.floor(Date.now() / 1000), states: [] };
}

function invoke(url) {
  return new Promise((resolve, reject) => {
    const headers = {};
    // R4-01：真实 Node HTTP 请求必带 Host；无 Host 的合成请求会被 DNS
    // rebinding 守卫拒绝（403），测试请求按真实形状补上 loopback Host。
    const req = {
      method: 'GET',
      url,
      headers: { host: '127.0.0.1:4325' },
      socket: { remoteAddress: '127.0.0.1' },
    };
    const res = {
      statusCode: 200,
      setHeader(name, value) {
        headers[String(name).toLowerCase()] = String(value);
      },
      writeHead(status, extra = {}) {
        this.statusCode = status;
        for (const [name, value] of Object.entries(extra)) {
          headers[String(name).toLowerCase()] = String(value);
        }
      },
      end(body) {
        resolve({
          status: this.statusCode,
          headers,
          bodyText: body,
          body: body ? JSON.parse(body) : null,
        });
      },
    };
    Promise.resolve(handler(req, res, () => reject(new Error('next')))).catch(
      reject,
    );
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('manual source without bounds reports fallback reason and routes to OpenSky', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('opensky-network.org')) {
      return reply(openSkyPayload());
    }
    throw new Error(`unexpected upstream ${url}`);
  };
  try {
    const res = await invoke('/?src=adsblol');
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-flight-requested'], 'adsblol');
    assert.equal(res.headers['x-flight-source'], 'opensky');
    assert.equal(
      res.headers['x-flight-fallback-reason'],
      'manual_adsblol_missing_bounds',
    );
    assert.equal(res.headers['x-opensky-cache'], 'MISS');
    assert.match(res.headers['x-opensky-upstream-ms'], /^\d+$/);
    assert.match(res.headers['server-timing'], /^opensky;dur=\d+$/);
    assert.equal(calls.filter((u) => u.includes('opensky')).length, 1);
    assert.equal(calls.filter((u) => /adsb\.lol|adsb\.fi/.test(u)).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('stale-while-revalidate serves STALE fast and coalesces background refresh', async () => {
  const originalFetch = globalThis.fetch;
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  let openSkyCalls = 0;
  let releaseSecond;
  const secondGate = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  globalThis.fetch = async (url) => {
    if (!String(url).includes('opensky-network.org')) {
      throw new Error(`unexpected upstream ${url}`);
    }
    openSkyCalls += 1;
    if (openSkyCalls === 2) await secondGate;
    return reply(openSkyPayload());
  };
  try {
    const url = '/?lat=31.11&lon=121.22&height=20000';
    const first = await invoke(url);
    assert.equal(first.headers['x-opensky-cache'], 'MISS');
    assert.equal(openSkyCalls, 1);

    shift = 10_000;
    const stale = await invoke(url);
    assert.equal(stale.headers['x-opensky-cache'], 'STALE');
    assert.equal(stale.headers['x-opensky-refresh'], 'background');
    assert.equal(stale.headers['x-opensky-auth'], 'anon');
    assert.match(stale.headers['x-opensky-upstream-ms'], /^\d+$/);
    await sleep(5);
    assert.equal(openSkyCalls, 2);

    // While the background refresh is in flight, more stale polls reuse it.
    const [s1, s2] = await Promise.all([invoke(url), invoke(url)]);
    assert.equal(s1.headers['x-opensky-cache'], 'STALE');
    assert.equal(s2.headers['x-opensky-cache'], 'STALE');
    assert.equal(s1.headers['x-opensky-refresh'], 'in_flight');
    assert.equal(s2.headers['x-opensky-refresh'], 'in_flight');
    assert.equal(openSkyCalls, 2);

    releaseSecond();
    await sleep(20);
    const fresh = await invoke(url);
    assert.equal(fresh.headers['x-opensky-cache'], 'HIT');
    assert.equal(openSkyCalls, 2);
  } finally {
    Date.now = realNow;
    releaseSecond?.();
    globalThis.fetch = originalFetch;
  }
});

test('cold-start race falls back to regional source within budget and warms cache', async () => {
  const originalFetch = globalThis.fetch;
  // raceWithBudget's timer is unref'd (so it can never pin a process alive);
  // keep a ref'd handle during the race test so the test runner does not
  // treat the unresolved race as an empty event loop.
  const keepAlive = setInterval(() => {}, 500);
  const previousBudget = process.env.OPENSKY_COLD_START_BUDGET_MS;
  process.env.OPENSKY_COLD_START_BUDGET_MS = '30';
  let openSkyCalls = 0;
  let releaseOpenSky;
  const openSkyGate = new Promise((resolve) => {
    releaseOpenSky = resolve;
  });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('opensky-network.org')) {
      openSkyCalls += 1;
      await openSkyGate;
      return reply(openSkyPayload());
    }
    if (u.includes('api.adsb.lol')) {
      return reply({
        ac: [
          {
            hex: 'abc123',
            flight: 'TEST123 ',
            lat: 31.2,
            lon: 121.2,
            alt_baro: 30000,
            track: 90,
            gs: 450,
          },
        ],
      });
    }
    throw new Error(`unexpected upstream ${url}`);
  };
  try {
    const url = '/?lat=31.22&lon=121.23&height=20000';
    const started = performance.now();
    const first = await invoke(url);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `cold-start race took ${elapsed}ms`);
    assert.equal(first.status, 200);
    assert.equal(first.headers['x-flight-source'], 'adsb.lol');
    assert.equal(first.headers['x-flight-requested'], 'opensky');
    assert.equal(first.headers['x-flight-count'], '1');
    assert.equal(openSkyCalls, 1);

    releaseOpenSky();
    await sleep(25);
    const second = await invoke(url);
    assert.equal(second.headers['x-opensky-cache'], 'HIT');
    assert.equal(second.headers['x-flight-source'], 'opensky');
    assert.equal(openSkyCalls, 1);
  } finally {
    clearInterval(keepAlive);
    process.env.OPENSKY_COLD_START_BUDGET_MS = previousBudget;
    releaseOpenSky?.();
    globalThis.fetch = originalFetch;
  }
});

test('live source exposes X-Flight-Fallback-Reason as degradedReason', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name) =>
        ({
          'x-flight-source': 'opensky',
          'x-feed-source': 'OpenSky Network',
          'x-flight-fallback-reason': 'manual_adsblol_missing_bounds',
        })[String(name).toLowerCase()] ?? null,
    },
    json: async () => ({ states: [], time: Math.floor(Date.now() / 1000) }),
  });
  const source = createFlightSource({ fetchImpl, feed: 'adsblol' });
  const snap = await source.getSnapshot();
  assert.equal(snap.degraded, true);
  assert.equal(snap.degradedReason, 'manual_adsblol_missing_bounds');
  assert.equal(snap.requestedSource, 'adsblol');
});

/**
 * Source-chain / failover tests:
 *  - ordered fallback, cooldown skip, recovery;
 *  - track local-archive fallback trims to the last continuous segment;
 *  - OpenSky whole-UTC-day windows stay within two partitions;
 *  - flight-row normalization drops malformed hex.
 *
 * Run:
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-source-failover.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resetSourceHealth,
  runSourceChain,
  sourceCooldownRemaining,
} from '../server/providers/common/source-chain.js';
import {
  lastContinuousTrack,
  trackBackfillProxies,
} from '../server/providers/aircraft/tracks.js';
import {
  normalizeOpenSkyFlight,
  utcDayWindow,
} from '../server/providers/aircraft/flightHistory.js';
import {
  assessFeedFreshness,
  assessFeedVolume,
  evaluateFeedWatchdog,
  isNearCameraHeight,
  FEED_AGING_MS,
  FEED_STALE_MS,
  FEED_STALE_STREAK,
  FEED_EMPTY_STREAK,
} from '../src/state/feedFreshness.js';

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

const loopbackReq = (url) => ({
  method: 'GET',
  url,
  headers: { host: '127.0.0.1:4300' },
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

test('source chain: primary failure falls through to backup and enters cooldown', async () => {
  resetSourceHealth();
  let primaryCalls = 0;
  const result = await runSourceChain({
    capability: 'route',
    sources: [
      {
        id: 'primary',
        cooldownMs: 60_000,
        run: async () => {
          primaryCalls += 1;
          throw new Error('HTTP 502');
        },
      },
      { id: 'backup', run: async () => ({ origin: 'ZSSS' }) },
    ],
  });
  assert.equal(result.source, 'backup');
  assert.deepEqual(result.value, { origin: 'ZSSS' });
  assert.equal(result.degraded, true);
  assert.equal(primaryCalls, 1);
  assert.ok(sourceCooldownRemaining('route', 'primary') > 0);

  const second = await runSourceChain({
    capability: 'route',
    sources: [
      { id: 'primary', run: async () => ({ origin: 'never' }) },
      { id: 'backup', run: async () => ({ origin: 'ZGSZ' }) },
    ],
  });
  assert.equal(second.source, 'backup');
  assert.equal(second.attempts[0].skipped, 'cooldown');
  assert.equal(primaryCalls, 1);
  resetSourceHealth();
});

test('source chain: null from primary is treated as empty, not success', async () => {
  resetSourceHealth();
  const result = await runSourceChain({
    capability: 'aircraft',
    sources: [
      { id: 'primary', run: async () => null },
      { id: 'backup', run: async () => ({ typeCode: 'A320' }) },
    ],
  });
  assert.equal(result.source, 'backup');
  assert.equal(result.value.typeCode, 'A320');
  assert.equal(result.attempts[0].error, 'empty result');
  resetSourceHealth();
});

test('track fallback: local archive keeps only the last continuous segment', async () => {
  const t0 = 1_796_200_000;
  const path = [
    [t0, 31.1, 121.1, 1000, 90, 0],
    [t0 + 600, 31.2, 121.2, 1100, 90, 0],
    [t0 + 5000, 22.5, 113.9, 900, 180, 0],
    [t0 + 5600, 22.6, 114.0, 800, 180, 0],
  ];
  const local = lastContinuousTrack(path);
  assert.equal(local.length, 2);
  assert.equal(local[0][0], t0 + 5000);

  const fetchImpl = async () =>
    new globalThis.Response(JSON.stringify({ error: 'upstream' }), {
      status: 502,
    });
  const handler = captureHandler(
    trackBackfillProxies({
      fetchImpl,
      tokenProvider: async () => 'token',
      localTrackProvider: async () => ({ path }),
    }),
    '/api/flights/track',
  );
  const res = fakeRes();
  await handler(loopbackReq('/?icao24=780b57'), res);
  assert.equal(res.status, 200);
  assert.equal(res.headers['x-track-source'], 'local-sqlite');
  const body = JSON.parse(String(res.body));
  assert.equal(body.path.length, 2);
  assert.equal(body.startTime, t0 + 5000);
});

test('track fallback: an oceanic high-altitude gap keeps the current flight', () => {
  const t0 = 1_796_200_000;
  const path = [
    [t0, 50, -30, 10500, 90, 0],
    [t0 + 3600, 50, -22, 10600, 90, 0],
    [t0 + 3650, 50, -21.8, 10600, 90, 0],
  ];
  const local = lastContinuousTrack(path);
  assert.equal(
    local.length,
    3,
    'a 60-minute cruise gap must not cut the origin',
  );
  assert.equal(local[0][0], t0);
});

test('track fallback: OAuth failure uses the local archive instead of 502', async () => {
  const t0 = 1_796_200_000;
  const path = [
    [t0, 22.5, 113.9, 900, 180, 0],
    [t0 + 600, 22.6, 114.0, 800, 180, 0],
  ];
  const handler = captureHandler(
    trackBackfillProxies({
      fetchImpl: async () => {
        throw new Error('fetch should not run without a token');
      },
      tokenProvider: async () => {
        throw new Error('auth endpoint down');
      },
      localTrackProvider: async () => ({ path }),
    }),
    '/api/flights/track',
  );
  const res = fakeRes();
  await handler(loopbackReq('/?icao24=780b57'), res);
  assert.equal(res.status, 200);
  assert.equal(res.headers['x-track-source'], 'local-sqlite');
  assert.equal(res.headers['x-track-fallback'], 'token_error');
  assert.equal(JSON.parse(String(res.body)).path.length, 2);
});

test('OpenSky history window: whole UTC days, max two partitions', () => {
  const now = Date.UTC(2026, 11, 3, 15, 0, 0);
  const one = utcDayWindow(1, now);
  assert.equal(one.end, Date.UTC(2026, 11, 3, 0, 0, 0) / 1000);
  assert.equal(one.begin, Date.UTC(2026, 11, 2, 0, 0, 0) / 1000);
  const two = utcDayWindow(2, now);
  assert.equal(two.begin, Date.UTC(2026, 11, 1, 0, 0, 0) / 1000);
  assert.equal(utcDayWindow(99, now).days, 2);
});

test('OpenSky flight row: lowercases hex and trims callsign, drops malformed hex', () => {
  assert.deepEqual(
    normalizeOpenSkyFlight({
      icao24: '780B57',
      callsign: ' CQH6923 ',
      firstSeen: 1,
      lastSeen: 2,
      estDepartureAirport: null,
      estArrivalAirport: 'ZGSZ',
    }),
    {
      icao24: '780b57',
      callsign: 'CQH6923',
      firstSeen: 1,
      lastSeen: 2,
      estDepartureAirport: null,
      estArrivalAirport: 'ZGSZ',
    },
  );
  assert.equal(normalizeOpenSkyFlight({ icao24: 'xyz' }), null);
  assert.equal(normalizeOpenSkyFlight(null), null);
});

test('feed freshness: fresh and aging never fail over', () => {
  const now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const fresh = assessFeedFreshness(now - 10_000, now, 0);
  assert.equal(fresh.level, 'fresh');
  assert.equal(fresh.shouldFailover, false);
  assert.equal(fresh.staleStreak, 0);
  const aging = assessFeedFreshness(now - FEED_AGING_MS - 1, now, 5);
  assert.equal(aging.level, 'aging');
  assert.equal(aging.staleStreak, 0);
  assert.equal(aging.shouldFailover, false);
});

test('feed freshness: requires consecutive stale polls before failover', () => {
  const now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const old = now - FEED_STALE_MS - 60_000;
  let streak = 0;
  for (let i = 0; i < FEED_STALE_STREAK - 1; i += 1) {
    const step = assessFeedFreshness(old, now, streak);
    assert.equal(step.level, 'stale');
    assert.equal(step.shouldFailover, false);
    streak = step.staleStreak;
  }
  const final = assessFeedFreshness(old, now, streak);
  assert.equal(final.staleStreak, FEED_STALE_STREAK);
  assert.equal(final.shouldFailover, true);
});

test('feed freshness: unknown or absent timestamp is neutral', () => {
  const result = assessFeedFreshness(null, Date.now(), 3);
  assert.equal(result.level, 'unknown');
  assert.equal(result.ageMs, null);
  assert.equal(result.staleStreak, 0);
  assert.equal(result.shouldFailover, false);
});

test('feed freshness: age cannot go negative when clocks disagree', () => {
  const now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const result = assessFeedFreshness(now + 60_000, now, 0);
  assert.equal(result.ageMs, 0);
  assert.equal(result.level, 'fresh');
});

test('feed volume: empty only fails over after a healthy baseline', () => {
  // 首次空包没有基线：中性，交给普通错误/重试。
  const firstEver = assessFeedVolume(0, 0, 0);
  assert.equal(firstEver.empty, true);
  assert.equal(firstEver.baseline, null);
  assert.equal(firstEver.shouldFailover, false);
  // 之前见过飞机，连续两拍为 0 才换源。
  let step = assessFeedVolume(0, 102, 0);
  assert.equal(step.baseline, 102);
  assert.equal(step.shouldFailover, false);
  step = assessFeedVolume(0, step.baseline, step.emptyStreak);
  assert.equal(step.emptyStreak, FEED_EMPTY_STREAK);
  assert.equal(step.shouldFailover, true);
  // 中途恢复非空，计数清零且基线只升不降。
  const recovered = assessFeedVolume(80, 120, 1);
  assert.equal(recovered.emptyStreak, 0);
  assert.equal(recovered.baseline, 120);
  assert.equal(recovered.shouldFailover, false);
  // 非数字计数按未知处理，不误触发。
  assert.equal(assessFeedVolume(null, 100, 1).shouldFailover, false);
});

test('feed watchdog: error responses never advance stale/empty counters', () => {
  const now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const verdict = evaluateFeedWatchdog({
    lastUpdate: now - FEED_STALE_MS - 10_000,
    count: 0,
    nowMs: now,
    error: 'HTTP 502',
    staleStreak: 1,
    emptyStreak: 1,
    baseline: 120,
  });
  assert.equal(verdict.skip, true);
  assert.equal(verdict.shouldFailover, false);
  assert.equal(verdict.reason, null);
  assert.equal(verdict.staleStreak, 1);
  assert.equal(verdict.emptyStreak, 1);
  assert.equal(verdict.baseline, 120);
});

test('feed watchdog: stale failover clears the empty streak', () => {
  const now = Date.UTC(2026, 11, 14, 10, 0, 0);
  let verdict = evaluateFeedWatchdog({
    lastUpdate: now - FEED_STALE_MS - 1,
    count: 0,
    nowMs: now,
    staleStreak: FEED_STALE_STREAK - 1,
    emptyStreak: 1,
    baseline: 80,
  });
  assert.equal(verdict.shouldFailover, true);
  assert.equal(verdict.reason, 'stale');
  assert.equal(verdict.emptyStreak, 0);
  assert.equal(verdict.staleStreak, 0);
  // 非换源拍只累计空包，不自行清零。
  verdict = evaluateFeedWatchdog({
    lastUpdate: now - 10_000,
    count: 0,
    nowMs: now,
    staleStreak: 0,
    emptyStreak: 1,
    baseline: 80,
  });
  assert.equal(verdict.reason, 'empty');
  assert.equal(verdict.shouldFailover, true);
  assert.equal(verdict.emptyStreak, 0);
});

test('feed watchdog: close camera zero is a viewport result, not an outage', () => {
  assert.equal(isNearCameraHeight(3_000), true);
  assert.equal(isNearCameraHeight(20_000), false);
  assert.equal(isNearCameraHeight(80_000), false);
  assert.equal(isNearCameraHeight(null), false);
  // 近景把 0 架按“未知”传给看门狗，不会推进空包计数。
  const verdict = evaluateFeedWatchdog({
    lastUpdate: Date.now() - 5_000,
    count: null,
    nowMs: Date.now(),
    staleStreak: 0,
    emptyStreak: 0,
    baseline: 120,
  });
  assert.equal(verdict.shouldFailover, false);
  assert.equal(verdict.emptyStreak, 0);
  assert.equal(verdict.baseline, 120);
});

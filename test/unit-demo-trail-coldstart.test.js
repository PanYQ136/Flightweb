// test/unit-demo-trail-coldstart.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  createDemoFleet,
  demoTrackHistory,
  landingHexes,
} from '../src/sources/demo/fleet.js';
import { createDemoFlightSource } from '../src/sources/demo/index.js';
import { createTrackingTrail } from '../src/layers/flights/trackingTrail.js';

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('demoTrackHistory returns immediate history at t=0s and t=0.5s (no 1s blank window)', () => {
  const startedAtMs = 1_766_000_000_000;
  const fleet = createDemoFleet({ count: 60, seed: 0x5eed });
  const landed0 = new Set(landingHexes(fleet, 0));

  const cruising = fleet.find(
    (item) =>
      !item.ground &&
      !landed0.has(item.hex) &&
      item.route.kind !== 'orbit' &&
      item.progress0 > 0.05,
  );
  assert.ok(cruising, 'expected a cruising non-landed demo aircraft');

  const rowsAt0 = demoTrackHistory(fleet, cruising.hex, {
    nowMs: startedAtMs,
    startedAtMs,
  });
  const rowsAtHalfSec = demoTrackHistory(fleet, cruising.hex, {
    nowMs: startedAtMs + 500,
    startedAtMs,
  });
  assert.ok(rowsAt0.length >= 2, 't=0s should return continuous history');
  assert.ok(
    rowsAtHalfSec.length >= 2,
    't=0.5s should return continuous history',
  );
  assert.equal(
    rowsAt0[rowsAt0.length - 1][0],
    startedAtMs / 1000,
    't=0s track head ends at frame-0 anchor',
  );
  assert.deepEqual(
    rowsAt0,
    rowsAtHalfSec,
    'cold-start window holds endSec=0 smoothly',
  );

  // progress0=0 的机动探针在 t=0s 至少产出起点记录（不返回空数组）
  const atOrigin = fleet.find(
    (item) => !item.ground && !landed0.has(item.hex) && item.progress0 === 0,
  );
  if (atOrigin) {
    const originRows = demoTrackHistory(fleet, atOrigin.hex, {
      nowMs: startedAtMs,
      startedAtMs,
    });
    assert.ok(
      originRows.length >= 1,
      'progress0=0 still emits origin row at t=0s',
    );
  }

  // 地面机与当帧落地机保持返回空数组
  const grounded = fleet.find((item) => item.ground);
  if (grounded) {
    assert.deepEqual(
      demoTrackHistory(fleet, grounded.hex, {
        nowMs: startedAtMs,
        startedAtMs,
      }),
      [],
    );
  }
  const landedHex = [...landed0][0];
  if (landedHex) {
    assert.deepEqual(
      demoTrackHistory(fleet, landedHex, { nowMs: startedAtMs, startedAtMs }),
      [],
    );
  }
});

test('createDemoFlightSource.getTrack returns non-empty replaceable track at t=0s', async () => {
  const startedAtMs = 1_766_000_000_000;
  const source = createDemoFlightSource({
    now: () => startedAtMs,
    count: 60,
    seed: 0x5eed,
  });
  const snap = await source.getSnapshot();
  assert.ok(
    Array.isArray(snap.records),
    'normalized snapshot exposes records array',
  );
  const target = snap.records.find(
    (rec) =>
      !rec.onGround &&
      Number.isFinite(rec.baroAltitudeM) &&
      rec.baroAltitudeM > 1000,
  );
  assert.ok(target, 'expected airborne record in demo snapshot');

  const track = await source.getTrack(target.reference ?? target.id);
  assert.equal(track.replace, true);
  assert.equal(track.complete, false);
  assert.ok(
    track.records.length >= 1,
    'demo getTrack should not be empty at t=0s',
  );
});

function createMockTrailHarness(getTrack, overrides = {}) {
  const icao = 'a10001';
  const controller = new AbortController();
  const flightState = {
    _viewer: null,
    _cockpitContactMode: false,
    _scratchWarmupNow: new Cesium.JulianDate(),
    _scratchWarmupTime: new Cesium.JulianDate(),
    _scratchTrailHead: new Cesium.Cartesian3(),
    lifetime: controller,
    fleetView: {
      positionHistory: new Map(),
      displayCourse: new Map(),
    },
    store: {
      records: { data: new Map([[icao, { sourceReference: icao }]]) },
      feed: { _source: { getTrack } },
    },
    tracking: {
      icao,
      trail: {
        setVisible() {},
        setPositions() {},
        clear() {},
        destroy() {},
      },
      trailBackfillToken: 0,
      trailFixes: [],
      trailBodyEndFix: null,
      trailBodyEndTimeSec: null,
      trailBodyDirty: false,
      trailBodyVersion: 0,
      trailHeadSeq: 0,
      trailHeadEntity: null,
      trailPreRenderRemove: null,
      trailPathPositions: [],
      trailPathHeights: [],
      trailPathTimes: [],
      trailPathSpeeds: [],
    },
  };
  const parts = {
    motion: {
      _isTrackWarmingUp: () => false,
      _trackedTrailCached: () => null,
      _trackedDisplayPosition: () => null,
      _trackedModelCenterWorld: () => null,
      _trackedModelEnvelopeM: () => 0,
      _trackedDisplayCourse: () => null,
    },
  };
  const services = {
    trail: { create: () => flightState.tracking.trail },
    terrain: {
      geoid: overrides.geoid ?? {
        ensureGeoidReady: async () => {},
        geoidHeight: () => 0,
      },
      groundFloor: overrides.groundFloor ?? {
        resolveGroundFloorCellsBounded: async () => {},
        floorAltitudeM: (baroM) => baroM,
        cachedGroundFloor: () => null,
      },
    },
  };
  const trail = createTrackingTrail({ flightState, parts, services });
  return { icao, flightState, trail };
}

function createDelayedGeoidHarness() {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let ensureCalls = 0;
  let resolveCalls = 0;
  const baseMs = Date.now() - 120_000;
  const harness = createMockTrailHarness(
    async () => ({
      replace: true,
      complete: true,
      records: [
        {
          observedAtMs: baseMs,
          latitude: 39.9,
          longitude: 116.3,
          baroAltitudeM: 9000,
        },
      ],
    }),
    {
      geoid: {
        ensureGeoidReady: async () => {
          ensureCalls += 1;
          await gate;
        },
        geoidHeight: () => 0,
      },
      groundFloor: {
        resolveGroundFloorCellsBounded: async () => {
          resolveCalls += 1;
        },
        floorAltitudeM: (baroM) => baroM,
        cachedGroundFloor: () => null,
      },
    },
  );
  return {
    ...harness,
    release: () => release(),
    getCounts: () => ({ ensureCalls, resolveCalls }),
  };
}

test('backfillTrail retries replaceable incomplete empty response and populates trail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const baseMs = Date.now() - 120_000;
  let calls = 0;
  const { icao, flightState, trail } = createMockTrailHarness(async () => {
    calls += 1;
    if (calls === 1) return { records: [], replace: true, complete: false };
    return {
      replace: true,
      complete: false,
      records: [
        {
          observedAtMs: baseMs,
          latitude: 39.9,
          longitude: 116.3,
          baroAltitudeM: 9000,
        },
        {
          observedAtMs: baseMs + 15_000,
          latitude: 39.92,
          longitude: 116.35,
          baroAltitudeM: 9050,
        },
        {
          observedAtMs: baseMs + 30_000,
          latitude: 39.94,
          longitude: 116.4,
          baroAltitudeM: 9100,
        },
      ],
    };
  });

  trail.startTrail(icao);
  await flushMicrotasks();
  assert.equal(calls, 1);
  assert.equal(flightState.tracking.trailFixes.length, 0);

  t.mock.timers.tick(1500);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(
    calls,
    2,
    'should retry once after empty incomplete replaceable response',
  );
  assert.equal(flightState.tracking.trailFixes.length, 3);
  trail.clearTrail();
});

test('backfillTrail does not retry empty complete response and clearTrail cancels retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let liveCalls = 0;
  const live = createMockTrailHarness(async () => {
    liveCalls += 1;
    return { records: [], replace: false, complete: true };
  });
  live.trail.startTrail(live.icao);
  await flushMicrotasks();
  t.mock.timers.tick(60_000);
  await flushMicrotasks();
  assert.equal(liveCalls, 1, 'complete empty response must not spam retries');
  live.trail.clearTrail();

  let demoCalls = 0;
  const demo = createMockTrailHarness(async () => {
    demoCalls += 1;
    return { records: [], replace: true, complete: false };
  });
  demo.trail.startTrail(demo.icao);
  await flushMicrotasks();
  assert.equal(demoCalls, 1);
  demo.trail.clearTrail();
  t.mock.timers.tick(60_000);
  await flushMicrotasks();
  assert.equal(demoCalls, 1, 'clearTrail must cancel pending backfill retry');
});

test('backfillTrail stops after clearTrail while ensureGeoidReady is pending', async () => {
  const harness = createDelayedGeoidHarness();
  const { icao, flightState, trail } = harness;

  trail.startTrail(icao);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(harness.getCounts().ensureCalls, 1, 'backfill waits on geoid');

  trail.clearTrail();
  harness.release();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.deepEqual(
    harness.getCounts(),
    { ensureCalls: 1, resolveCalls: 0 },
    'stale target must not resolve terrain after geoid wait',
  );
  assert.equal(flightState.tracking.trailFixes.length, 0);
});

test('backfillTrail stops after lifetime abort while ensureGeoidReady is pending', async () => {
  const harness = createDelayedGeoidHarness();
  const { icao, flightState, trail } = harness;

  trail.startTrail(icao);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(harness.getCounts().ensureCalls, 1, 'backfill waits on geoid');

  flightState.lifetime.abort();
  harness.release();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.deepEqual(
    harness.getCounts(),
    { ensureCalls: 1, resolveCalls: 0 },
    'aborted lifetime must not resolve terrain after geoid wait',
  );
  assert.equal(flightState.tracking.trailFixes.length, 0);
});

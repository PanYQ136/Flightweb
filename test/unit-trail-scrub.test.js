import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Cesium from 'cesium';
import {
  clampOffsetElevation,
  easeInOutCubic,
  formatFixTime,
  interpolateFixMetadata,
  interpolateOffset,
  nearestFixMetadata,
  projectToPolyline,
  projectWithin,
  simplifyScreenPolyline,
  valueAlongPath,
} from '../src/layers/flights/trailScrubCore.js';
import { createTrailScrub } from '../src/layers/flights/trailScrub.js';

test('createTrailScrub publishes the controller API on tracking.scrub', () => {
  const flightState = { tracking: {} };
  const api = createTrailScrub({
    flightState,
    parts: {},
    services: {},
    getPath: () => ({ positions: [], heights: [], times: [], speeds: [] }),
  });
  assert.equal(flightState.tracking.scrub, api);
  assert.equal(typeof flightState.tracking.scrub.consumeClick, 'function');
  assert.equal(typeof flightState.tracking.scrub.attachInput, 'function');
  assert.equal(flightState.tracking.scrub.active, false);
  assert.equal(flightState.tracking.scrub.consumeClick(), false);
});

test('projectToPolyline snaps to the closest segment and returns its original index', () => {
  const points = [
    { x: 0, y: 0, index: 0 },
    { x: 100, y: 0, index: 1 },
    { x: 100, y: 100, index: 2 },
  ];
  const hit = projectToPolyline({ x: 120, y: 50 }, points);
  assert.equal(hit.index, 1);
  assert.equal(hit.nextIndex, 2);
  assert.equal(hit.t, 0.5);
  assert.equal(hit.x, 100);
  assert.equal(hit.y, 50);
  assert.equal(hit.distancePx, 20);
});

test('projectToPolyline clamps beyond the endpoints and projectWithin applies the hit radius', () => {
  const points = [
    { x: 0, y: 0, index: 0 },
    { x: 10, y: 0, index: 1 },
  ];
  const beyond = projectToPolyline({ x: -25, y: 0 }, points);
  assert.equal(beyond.index, 0);
  assert.equal(beyond.t, 0);
  assert.equal(beyond.x, 0);
  assert.equal(beyond.distancePx, 25);
  assert.equal(projectWithin({ x: 5, y: 8 }, points, 8)?.distancePx, 8);
  assert.equal(projectWithin({ x: 5, y: 9 }, points, 8), null);
});

test('nearestFixMetadata walks once and gives each rendered vertex its closest fix', () => {
  const fixes = [
    { position: { x: 0, y: 0, z: 0 }, timeSec: 100, speedMps: 0 },
    { position: { x: 10, y: 0, z: 0 }, timeSec: 110, speedMps: 40 },
    { position: { x: 30, y: 0, z: 0 }, timeSec: 130, speedMps: 80 },
  ];
  const positions = [
    { x: 0, y: 0, z: 0 },
    { x: 4, y: 0, z: 0 },
    { x: 10, y: 0, z: 0 },
    { x: 20, y: 0, z: 0 },
    { x: 30, y: 0, z: 0 },
  ];
  const meta = nearestFixMetadata(positions, fixes);
  assert.deepEqual(meta.times, [100, 100, 110, 110, 130]);
  assert.deepEqual(meta.speeds, [0, 0, 40, 40, 80]);
});

test('valueAlongPath interpolates and tolerates a missing endpoint', () => {
  assert.equal(valueAlongPath(0, 0.5, [100, 120]), 110);
  assert.equal(valueAlongPath(0, 0.5, [100, 120], 2), 110);
  assert.equal(valueAlongPath(1, 0.5, [100, null]), 100);
  assert.equal(valueAlongPath(0, 0.5, [null, 120]), 120);
  assert.equal(valueAlongPath(0, 0.5, []), null);
});

test('interpolateOffset keeps radius continuity and rotates direction', () => {
  const mid = interpolateOffset(
    { x: 0, y: -100, z: 0 },
    { x: 100, y: 0, z: 0 },
    0.5,
  );
  assert.ok(Math.abs(Math.hypot(mid.x, mid.y, mid.z) - 100) < 1e-6);
  assert.ok(mid.x > 0 && mid.x < 100);
  assert.ok(mid.y < 0 && mid.y > -100);
  const start = interpolateOffset(
    { x: 0, y: -100, z: 0 },
    { x: 100, y: 0, z: 0 },
    0,
  );
  const end = interpolateOffset(
    { x: 0, y: -100, z: 0 },
    { x: 100, y: 0, z: 0 },
    1,
  );
  assert.deepEqual(start, { x: 0, y: -100, z: 0 });
  assert.deepEqual(end, { x: 100, y: 0, z: 0 });
});

test('interpolateOffset stays finite for antipodal directions', () => {
  const mid = interpolateOffset(
    { x: 0, y: 0, z: 10 },
    { x: 0, y: 0, z: -10 },
    0.5,
  );
  assert.ok(
    Number.isFinite(mid.x) && Number.isFinite(mid.y) && Number.isFinite(mid.z),
  );
  assert.ok(Math.abs(Math.hypot(mid.x, mid.y, mid.z) - 10) < 1e-9);
});

test('easeInOutCubic is clamped and symmetric around the midpoint', () => {
  assert.equal(easeInOutCubic(-1), 0);
  assert.equal(easeInOutCubic(2), 1);
  assert.equal(easeInOutCubic(0.5), 0.5);
  assert.ok(Math.abs(easeInOutCubic(0.25) + easeInOutCubic(0.75) - 1) < 1e-9);
});

test('interpolateFixMetadata spreads time and speed along the path', () => {
  const fixes = [
    { position: { x: 0, y: 0, z: 0 }, timeSec: 100, speedMps: 0 },
    { position: { x: 10, y: 0, z: 0 }, timeSec: 110, speedMps: 40 },
    { position: { x: 30, y: 0, z: 0 }, timeSec: 130, speedMps: 80 },
  ];
  const positions = [
    { x: 0, y: 0, z: 0 },
    { x: 4, y: 0, z: 0 },
    { x: 10, y: 0, z: 0 },
    { x: 20, y: 0, z: 0 },
    { x: 30, y: 0, z: 0 },
  ];
  const meta = interpolateFixMetadata(positions, fixes);
  assert.deepEqual(meta.times, [100, 104, 110, 120, 130]);
  assert.deepEqual(meta.speeds, [0, 16, 40, 60, 80]);
  assert.deepEqual(interpolateFixMetadata([], fixes), {
    times: [],
    speeds: [],
  });
});

test('clampOffsetElevation preserves range and azimuth', () => {
  const inBand = clampOffsetElevation({ x: 0, y: -100, z: 0 }, -0.1, 1.4);
  assert.equal(inBand.clamped, false);
  assert.equal(inBand.elevationRad, 0);
  const high = clampOffsetElevation({ x: 30, y: -40, z: 400 }, -0.1, 1.43);
  assert.equal(high.clamped, true);
  const before = Math.hypot(30, -40, 400);
  const after = Math.hypot(high.x, high.y, high.z);
  assert.ok(Math.abs(before - after) < 1e-9);
  assert.ok(Math.abs(Math.atan2(high.y, high.x) - Math.atan2(-40, 30)) < 1e-9);
  assert.ok(Math.abs(high.elevationRad - 1.43) < 1e-9);
  assert.equal(clampOffsetElevation({ x: 0, y: 0, z: 10 }, -0.1, 1.4), null);
});

test('simplifyScreenPolyline keeps visible vertices and the tail', () => {
  const points = [
    { x: 0, y: 0, index: 0 },
    { x: 0.5, y: 0, index: 1 },
    { x: 10, y: 0, index: 2 },
    { x: 10.4, y: 0, index: 3 },
  ];
  const simplified = simplifyScreenPolyline(points, 1.5);
  assert.deepEqual(
    simplified.map((point) => point.index),
    [0, 2, 3],
  );
  assert.deepEqual(simplifyScreenPolyline([], 1.5), []);
});

test('formatFixTime renders UTC and rejects missing values', () => {
  assert.equal(formatFixTime(0), '00:00:00Z');
  assert.equal(
    formatFixTime(Date.UTC(2026, 11, 14, 9, 5, 7) / 1000),
    '09:05:07Z',
  );
  assert.equal(formatFixTime(null), '--:--:--Z');
});

test('trail scrub: screenPath cache short-circuits getPath and invalidates on state changes', () => {
  let pathCalls = 0;
  let course = 45;
  const p0 = new Cesium.Cartesian3(0, 0, 0);
  const p1 = new Cesium.Cartesian3(20, 0, 0);
  const endFix = {
    timeSec: 100,
    position: p1,
    trackDeg: 45,
    speedMps: 200,
    verticalRateMps: 0,
  };
  const flightState = {
    tracking: {
      icao: null,
      trailBodyVersion: 1,
      trailBodyEndFix: endFix,
      trailPathPositions: [p0, p1],
      trailPathHeights: [10000, 10000],
      trailPathTimes: [90, 100],
      trailPathSpeeds: [200, 200],
    },
    _viewer: {
      camera: {
        positionWC: new Cesium.Cartesian3(0, 0, 1000),
        directionWC: new Cesium.Cartesian3(0, 0, -1),
        upWC: new Cesium.Cartesian3(0, 1, 0),
      },
      scene: {
        cartesianToCanvasCoordinates(point, out) {
          out.x = point.x;
          out.y = point.y;
          return out;
        },
      },
    },
  };
  const api = createTrailScrub({
    flightState,
    parts: {
      motion: {
        _trackedDisplayCourse: () => course,
      },
    },
    services: {},
    getPath() {
      pathCalls += 1;
      return {
        positions: [p0, p1],
        heights: [10000, 10000],
        times: [90, 100],
        speeds: [200, 200],
      };
    },
  });

  assert.ok(api.hitTest({ x: 10, y: 0 }));
  assert.ok(api.hitTest({ x: 10, y: 0 }));
  assert.equal(pathCalls, 1, 'same frame reuses cached screen path');

  flightState.tracking.trailBodyVersion += 1;
  assert.ok(api.hitTest({ x: 10, y: 0 }));
  assert.equal(pathCalls, 2, 'body version change invalidates cache');

  course = 90;
  assert.ok(api.hitTest({ x: 10, y: 0 }));
  assert.equal(pathCalls, 3, 'display course change invalidates cache');

  flightState._viewer.camera.positionWC = new Cesium.Cartesian3(1, 0, 1000);
  assert.ok(api.hitTest({ x: 10, y: 0 }));
  assert.equal(pathCalls, 4, 'camera move invalidates cache');

  api.dispose();
  assert.ok(api.hitTest({ x: 10, y: 0 }));
  assert.equal(pathCalls, 5, 'dispose/reset clears the screen cache');
});

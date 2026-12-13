import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  easeInOutCubic,
  formatFixTime,
  interpolateOffset,
  nearestFixMetadata,
  projectToPolyline,
  projectWithin,
  valueAlongPath,
} from '../src/layers/flights/trailScrubCore.js';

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

test('formatFixTime renders UTC and rejects missing values', () => {
  assert.equal(formatFixTime(0), '00:00:00Z');
  assert.equal(
    formatFixTime(Date.UTC(2026, 11, 14, 9, 5, 7) / 1000),
    '09:05:07Z',
  );
  assert.equal(formatFixTime(null), '--:--:--Z');
});

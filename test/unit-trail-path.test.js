/**
 * Track-trail geometry tests: sparse fixes must become one continuous curve,
 * the body must clip at the delayed display clock, and the head must start on
 * the body's last fix and end on the aircraft.
 *
 * Run:
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-trail-path.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  buildTrailBody,
  buildTrailHead,
  normalizeTrailFixes,
  trailFixAtOrBefore,
} from '../src/render/trailPath.js';

function fix(lat, lon, altM, timeSec, trackDeg = 90, speedMps = 200) {
  return {
    timeSec,
    position: Cesium.Cartesian3.fromDegrees(lon, lat, altM),
    trackDeg,
    speedMps,
    verticalRateMps: 0,
  };
}

function distance(a, b) {
  return Cesium.Cartesian3.distance(a, b);
}

function headingDeg(a, b) {
  const up = Cesium.Ellipsoid.WGS84.cartesianToCartographic(a);
  const frame = Cesium.Transforms.eastNorthUpToFixedFrame(
    Cesium.Cartesian3.fromRadians(up.longitude, up.latitude, up.height),
  );
  const inv = Cesium.Matrix4.inverseTransformation(frame, new Cesium.Matrix4());
  const local = Cesium.Matrix4.multiplyByPoint(inv, b, new Cesium.Cartesian3());
  return (Math.atan2(local.x, local.y) * 180) / Math.PI;
}

function angleDiff(a, b) {
  let d = ((b - a + 540) % 360) - 180;
  return Math.abs(d);
}

test('trail fixes: sorts by feed time and drops duplicate positions', () => {
  const a = fix(0, 0, 10000, 10);
  const b = fix(0, 0.01, 10000, 20);
  const duplicate = fix(0, 0.01, 10000, 20.001);
  const normalized = normalizeTrailFixes([b, duplicate, a]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].timeSec, 10);
  assert.equal(normalized[1].timeSec, 20);
  assert.equal(trailFixAtOrBefore(normalized, 15).timeSec, 10);
  assert.equal(trailFixAtOrBefore(normalized, 20).timeSec, 20);
  assert.equal(trailFixAtOrBefore(normalized, 9), null);
});

test('trail body: clips at the delayed display clock, never draws the future', () => {
  const fixes = [
    fix(0, 0, 10000, 0, 90, 74),
    fix(0, 0.01, 10000, 15, 90, 74),
    fix(0, 0.02, 10000, 30, 90, 74),
  ];
  const body = buildTrailBody(fixes, 16);
  assert.ok(body.endFix);
  assert.equal(body.endFix.timeSec, 15);
  assert.ok(body.positions.length > 2);
  assert.ok(
    distance(body.positions.at(-1), fixes[1].position) < 0.01,
    'body ends on the last visible fix',
  );
  assert.ok(
    body.positions.every((p) => distance(p, fixes[2].position) > 500),
    'a future fix must not be painted',
  );
});

test('trail body: keeps the entire current flight by default', () => {
  const fixes = [];
  for (let i = 0; i <= 30; i++) {
    fixes.push(fix(0, i * 0.01, 10000, i * 60, 90, 250));
  }
  const body = buildTrailBody(fixes, 30 * 60);
  assert.equal(body.endFix.timeSec, 30 * 60);
  assert.ok(
    distance(body.positions[0], fixes[0].position) < 1,
    'body starts at the first known fix, not a 10-minute cut',
  );
  assert.ok(
    distance(body.positions.at(-1), fixes.at(-1).position) < 1,
    'body ends on the latest visible fix',
  );
  assert.ok(body.positions.length <= 6000, 'full flight stays within budget');
});

test('trail body: explicit windowSec still clips when a caller opts in', () => {
  const fixes = [];
  for (let i = 0; i <= 30; i++) {
    fixes.push(fix(0, i * 0.01, 10000, i * 60, 90, 250));
  }
  const body = buildTrailBody(fixes, 30 * 60, { windowSec: 600 });
  assert.equal(body.endFix.timeSec, 30 * 60);
  assert.ok(
    distance(body.positions[0], fixes[20].position) < 1,
    'explicit 10-minute window starts on its boundary',
  );
});

test('trail body: straight sparse fixes stay straight and are densified', () => {
  const fixes = [
    fix(0, 0, 10000, 0, 90, 74),
    fix(0, 0.01, 10000, 15, 90, 74),
    fix(0, 0.02, 10000, 30, 90, 74),
  ];
  const body = buildTrailBody(fixes, 30);
  assert.ok(body.positions.length > fixes.length * 4);
  for (let i = 1; i < body.positions.length; i++) {
    assert.ok(
      distance(body.positions[i - 1], body.positions[i]) < 250,
      'densified samples are closer than the 1.1 km raw fix gap',
    );
  }
  const headings = [];
  for (let i = 1; i < body.positions.length; i++) {
    headings.push(headingDeg(body.positions[i - 1], body.positions[i]));
  }
  for (let i = 1; i < headings.length; i++) {
    assert.ok(
      angleDiff(headings[i - 1], headings[i]) < 2,
      'straight path must not introduce wiggles',
    );
  }
  assert.ok(
    distance(body.positions.at(-1), fixes[2].position) < 0.01,
    'last sample is the real fix',
  );
});

test('trail body: a 90-degree fix corner is rounded, not corner-cut', () => {
  // A -> B north, B -> C east. Raw track jumps 0 -> 45 -> 90 at B.
  const a = fix(0, 0, 10000, 0, 0, 220);
  const b = fix(0.03, 0, 10000, 15, 45, 220);
  const c = fix(0.03, 0.03, 10000, 30, 90, 220);
  const body = buildTrailBody([a, b, c], 30);
  assert.ok(body.positions.length > 40);
  let nearestB = Infinity;
  for (const p of body.positions)
    nearestB = Math.min(nearestB, distance(p, b.position));
  assert.ok(nearestB < 1, 'curve still passes through the real fix');
  const headings = [];
  for (let i = 1; i < body.positions.length; i++) {
    headings.push(headingDeg(body.positions[i - 1], body.positions[i]));
  }
  let maxTurn = 0;
  for (let i = 1; i < headings.length; i++) {
    maxTurn = Math.max(maxTurn, angleDiff(headings[i - 1], headings[i]));
  }
  assert.ok(
    maxTurn < 40,
    `corner should be spread over many samples, got ${maxTurn.toFixed(1)}°`,
  );
  assert.ok(
    distance(body.positions.at(-1), c.position) < 0.01,
    'curve ends on the last fix',
  );
});

test('trail head: starts on the last body fix, ends on the aircraft, curved', () => {
  const start = Cesium.Cartesian3.fromDegrees(0, 0, 10000);
  const end = Cesium.Cartesian3.fromDegrees(0, 0.01, 10000);
  const head = buildTrailHead(start, end, {
    startTrackDeg: 0,
    endTrackDeg: 90,
    speedMps: 100,
    spacingM: 50,
  });
  assert.ok(head.length >= 6);
  assert.ok(distance(head[0], start) < 0.01);
  assert.ok(distance(head.at(-1), end) < 0.01);
  for (let i = 1; i < head.length; i++) {
    assert.ok(distance(head[i - 1], head[i]) < 200);
  }
  assert.ok(
    head.some((p) => distance(p, start) > 200 && distance(p, end) > 200),
    'head has intermediate samples, not a two-point chord',
  );
});

test('trail body: maxPoints caps the render array', () => {
  const fixes = [];
  for (let i = 0; i < 100; i++) {
    fixes.push(fix(0, i * 0.002, 10000, i * 15, 90, 150));
  }
  const body = buildTrailBody(fixes, 100 * 15, { maxPoints: 60 });
  assert.ok(body.positions.length <= 60);
  assert.ok(
    distance(body.positions[0], fixes[0].position) < 0.01,
    'decimation keeps the origin endpoint',
  );
  assert.ok(
    distance(body.positions.at(-1), fixes.at(-1).position) < 0.01,
    'decimation keeps the real endpoint',
  );
});

test('trail body: a far-history 90-degree turn gets extra Hermite samples', () => {
  const a = fix(0, 0, 10000, 0, 90, 200);
  const b = fix(0, 0.018, 10000, 60, 90, 200); // ~2 km east
  const c = fix(0.018, 0.018, 10000, 120, 0, 200); // ~2 km north
  const d = fix(0.018, 0.75, 10000, 180, 90, 200); // ~81 km tail -> turn > 40 km out
  const body = buildTrailBody([a, b, c, d], 180);
  assert.ok(body.positions.every((p) => Number.isFinite(p.x)));
  const midpoint = new Cesium.Cartesian3(
    (b.position.x + c.position.x) / 2,
    (b.position.y + c.position.y) / 2,
    (b.position.z + c.position.z) / 2,
  );
  const nearTurn = body.positions.filter((p) => distance(p, midpoint) < 500);
  assert.ok(
    nearTurn.length > 0,
    'old turning segment receives interior samples instead of one chord',
  );
});

test('trail body: a backfill turn without trackDeg stays finite and above ground', () => {
  const fixes = [
    fix(0, 0, 10000, 0, null, 200),
    fix(0, 0.018, 10000, 60, null, 200),
    fix(0.018, 0.018, 10000, 120, null, 200),
    fix(0.018, 0.75, 10000, 180, null, 200),
  ];
  const body = buildTrailBody(fixes, 180);
  assert.ok(body.positions.length > fixes.length);
  assert.ok(
    body.positions.every(
      (p) =>
        Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z),
    ),
  );
  assert.ok(
    body.heights.every((h) => Number.isFinite(h) && h > 0),
    'long-leg height correction must not dip below ground',
  );
});

test('trail body: derived tangents average 350 and 10 toward north, not south', () => {
  const a = fix(0, 0, 10000, 0, null, 200);
  const b = fix(0.1, -0.01765, 10000, 600, null, 200);
  const c = fix(0.2, 0, 10000, 1200, null, 200);
  const body = buildTrailBody([a, b, c], 1200);
  let southward = 0;
  for (let i = 1; i < body.positions.length; i += 1) {
    const h = headingDeg(body.positions[i - 1], body.positions[i]);
    const normalized = ((h % 360) + 360) % 360;
    if (normalized > 120 && normalized < 240) southward += 1;
  }
  assert.equal(southward, 0, 'curve must keep progressing north');
});

test('trail body: decimation preserves endpoints and hard point budget', () => {
  const fixes = [];
  for (let i = 0; i < 260; i += 1) {
    fixes.push(
      fix(
        i % 2 === 0 ? 0 : 0.001,
        i * 0.02,
        10000,
        i * 60,
        i % 2 === 0 ? 0 : 90,
        200,
      ),
    );
  }
  const body = buildTrailBody(fixes, 259 * 60, { maxPoints: 200 });
  assert.ok(body.positions.length <= 200);
  assert.ok(distance(body.positions[0], fixes[0].position) < 0.01);
  assert.ok(distance(body.positions.at(-1), fixes.at(-1).position) < 0.01);

  const tiny = buildTrailBody(
    [
      fix(0, 0, 10000, 0, 90, 200),
      fix(0, 0.01, 10000, 60, 90, 200),
      fix(0, 0.02, 10000, 120, 90, 200),
    ],
    120,
    { maxPoints: 2 },
  );
  assert.equal(tiny.positions.length, 2);
  assert.ok(
    distance(tiny.positions[0], Cesium.Cartesian3.fromDegrees(0, 0, 10000)) < 1,
  );
  assert.ok(
    distance(tiny.positions[1], Cesium.Cartesian3.fromDegrees(0.02, 0, 10000)) <
      1,
  );
});

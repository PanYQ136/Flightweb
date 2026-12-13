import test from 'node:test';
import assert from 'node:assert/strict';
import {
  trackedPoseFromRecord,
  gearTargetFor,
  flapsTargetFor,
} from '../src/layers/flights/trackedPose.js';

test('tracked pose reads flat FlightRecords fields', () => {
  const pose = trackedPoseFromRecord(
    { onGround: true, velocity: 22.5, verticalRate: -3.2 },
    900,
  );
  assert.equal(pose.grounded, true);
  assert.equal(pose.groundSpeedMs, 22.5);
  assert.equal(pose.verticalRateMps, -3.2);
});

test('tracked pose ignores nested meta and clamps bad speed', () => {
  const pose = trackedPoseFromRecord(
    { meta: { onGround: true, velocity: 9, verticalRate: 4 } },
    0,
  );
  assert.equal(pose.grounded, true); // altitude < 60 m, not nested meta
  assert.equal(pose.groundSpeedMs, 0);
  assert.equal(pose.verticalRateMps, 0);
});

test('tracked pose treats non-finite values as zero', () => {
  const pose = trackedPoseFromRecord(
    { onGround: false, velocity: null, verticalRate: undefined },
    12000,
  );
  assert.equal(pose.grounded, false);
  assert.equal(pose.groundSpeedMs, 0);
  assert.equal(pose.verticalRateMps, 0);
});

test('gear extends in low-altitude approach and keeps hysteresis', () => {
  assert.equal(gearTargetFor({ altitudeM: 0, grounded: true }), 1);
  // 917 m 正是上一轮截图的高度：旧 900 m 门限把轮收起，进近构型看起来缺轮。
  assert.equal(
    gearTargetFor({ altitudeM: 917, groundSpeedMs: 250, currentGear: 0 }),
    1,
  );
  // 已放下时，1,600–2,200 m 之间保持放下，避免门限抖动。
  assert.equal(
    gearTargetFor({ altitudeM: 1900, groundSpeedMs: 250, currentGear: 1 }),
    1,
  );
  assert.equal(
    gearTargetFor({ altitudeM: 2400, groundSpeedMs: 250, currentGear: 1 }),
    0,
  );
  // 已收起时，只有低于 1,600 m 才放下。
  assert.equal(
    gearTargetFor({ altitudeM: 1700, groundSpeedMs: 250, currentGear: 0 }),
    0,
  );
  // 明显下降的低空进近即使稍高于 1,600 m 也放轮。
  assert.equal(
    gearTargetFor({
      altitudeM: 2100,
      verticalRateMps: -5,
      groundSpeedMs: 280,
      currentGear: 0,
    }),
    1,
  );
});

test('flaps follow the same low-altitude phase as gear', () => {
  assert.equal(flapsTargetFor({ grounded: true, altitudeM: 0 }), 0.6);
  assert.equal(flapsTargetFor({ grounded: false, altitudeM: 917 }), 0.3);
  assert.equal(flapsTargetFor({ grounded: false, altitudeM: 3000 }), 0);
});

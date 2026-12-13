import test from 'node:test';
import assert from 'node:assert/strict';
import { trackedPoseFromRecord } from '../src/layers/flights/trackedPose.js';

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

/**
 * Altitude-ramp tests: stop anchors must render as the exact sRGB values the
 * bench verified (tools/trail-gradient-check.html), out-of-range altitudes
 * clamp instead of extrapolating, and alpha must pass through untouched.
 *
 * Run:
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-trail-color.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRAIL_ALTITUDE_STOPS,
  trailColorAt,
} from '../src/render/trailColor.js';

function rgb255(color) {
  return [
    Math.round(color.red * 255),
    Math.round(color.green * 255),
    Math.round(color.blue * 255),
  ];
}

test('trail colour: each stop renders its exact anchor RGB', () => {
  for (const stop of TRAIL_ALTITUDE_STOPS) {
    assert.deepEqual(
      rgb255(trailColorAt(stop.altM, 1)),
      stop.rgb,
      `alt=${stop.altM}`,
    );
  }
});

test('trail colour: below the floor and above the ceiling clamp', () => {
  assert.deepEqual(
    rgb255(trailColorAt(-20_000, 1)),
    TRAIL_ALTITUDE_STOPS[0].rgb,
  );
  assert.deepEqual(
    rgb255(trailColorAt(90_000, 1)),
    TRAIL_ALTITUDE_STOPS[TRAIL_ALTITUDE_STOPS.length - 1].rgb,
  );
});

test('trail colour: a missing altitude falls back to the floor colour', () => {
  assert.deepEqual(
    rgb255(trailColorAt(Number.NaN, 1)),
    TRAIL_ALTITUDE_STOPS[0].rgb,
  );
});

test('trail colour: alpha passes through and interpolates in RGB', () => {
  const c = trailColorAt(5000, 0.4);
  assert.equal(c.alpha, 0.4);
  // 5000 m sits between the 3500 m and 5500 m stops: red must fall, green
  // must stay high, blue must rise — no wrap-around hue jump.
  const lower = trailColorAt(3500, 1);
  const upper = trailColorAt(5500, 1);
  assert.ok(c.red < lower.red && c.red > upper.red);
  assert.ok(c.blue > lower.blue && c.blue < upper.blue);
});

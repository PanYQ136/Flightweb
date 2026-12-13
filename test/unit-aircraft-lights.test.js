import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIRCRAFT_LIGHTS,
  AIRFRAME_BOUNDS,
  anchorsForFamily,
} from '../src/layers/flights/aircraftLightAnchors.js';
import { isNearModel } from '../src/layers/flights/aircraftLightRig.js';

// sf34 的 CSL 帧轴特殊（x 展向 / y 垂向 / z 前向），不与 FSLTL 成品 bounds
// 共用校验；其余族必须把灯点夹回真实机体范围。
const SKIP = new Set(['sf34']);

test('corrected anchors stay inside every airframe', () => {
  for (const family of Object.keys(AIRCRAFT_LIGHTS)) {
    const bounds = AIRFRAME_BOUNDS[family];
    if (!bounds || SKIP.has(family)) continue;
    const anchors = anchorsForFamily(family);
    for (const def of anchors) {
      const [x, y, z] = def.p;
      assert.ok(
        y >= bounds.bottom - 0.2 && y <= bounds.top + 0.2,
        `${family}/${def.id} y=${y} outside`,
      );
      assert.ok(
        z >= bounds.tail - 0.2 && z <= bounds.nose + 0.2,
        `${family}/${def.id} z=${z} outside`,
      );
      assert.ok(Number.isFinite(x), `${family}/${def.id} x invalid`);
    }
  }
});

test('tail, beacon and landing anchors use the real airframe extents', () => {
  for (const family of Object.keys(AIRFRAME_BOUNDS)) {
    if (SKIP.has(family)) continue;
    const bounds = AIRFRAME_BOUNDS[family];
    const height = bounds.top - bounds.bottom;
    const length = bounds.nose - bounds.tail;
    const anchors = anchorsForFamily(family);
    const byId = new Map(anchors.map((def) => [def.id, def]));

    const tail = byId.get('nav-tail').p;
    assert.ok(tail[1] >= bounds.bottom + height * 0.55, `${family} tail low`);
    assert.ok(tail[2] <= bounds.tail + length * 0.12, `${family} tail forward`);

    const beaconTail = byId.get('beacon-tail-l').p;
    assert.ok(
      beaconTail[2] <= bounds.tail + length * 0.35,
      `${family} beacon z`,
    );
    assert.ok(
      beaconTail[1] >= bounds.bottom + height * 0.25,
      `${family} beacon y`,
    );

    const belly = byId.get('beacon-belly-l').p;
    assert.ok(belly[1] <= bounds.bottom + height * 0.3, `${family} belly`);

    const landing = byId.get('landing-left').p;
    assert.ok(landing[2] >= bounds.nose - length * 0.3, `${family} landing z`);
    assert.ok(
      landing[1] <= bounds.bottom + height * 0.35,
      `${family} landing y`,
    );
  }
});

test('navigation and strobe lights keep aviation left/right signs', () => {
  for (const family of Object.keys(AIRCRAFT_LIGHTS)) {
    if (SKIP.has(family)) continue;
    const byId = new Map(anchorsForFamily(family).map((def) => [def.id, def]));
    for (const [leftId, rightId] of [
      ['nav-left', 'nav-right'],
      ['strobe-left', 'strobe-right'],
    ]) {
      assert.ok(byId.get(leftId).p[0] < 0, `${family} ${leftId} not left`);
      assert.ok(byId.get(rightId).p[0] > 0, `${family} ${rightId} not right`);
      assert.ok(
        Math.abs(
          Math.abs(byId.get(leftId).p[0]) - Math.abs(byId.get(rightId).p[0]),
        ) < 0.6,
        `${family} ${leftId}/${rightId} asymmetric`,
      );
    }
  }
});

test('anchorsForFamily does not mutate the shared table', () => {
  const before = JSON.stringify(AIRCRAFT_LIGHTS.a306);
  anchorsForFamily('a306');
  assert.equal(JSON.stringify(AIRCRAFT_LIGHTS.a306), before);
});

test('FSLTL models are detected even when Cesium drops model.url', () => {
  for (const model of [
    { url: '/models/fsltl/a20n/a20n-wide.glb' },
    { _gevModelUrl: '/models/fsltl/a20n/a20n-wide.glb' },
    { _gevSpecKey: '/models/fsltl/b789/b789-wide.glb@1' },
  ]) {
    assert.equal(isNearModel(model), true);
  }
  assert.equal(isNearModel({ url: '/models/a320/CCA.glb' }), false);
  assert.equal(isNearModel(null), false);
});

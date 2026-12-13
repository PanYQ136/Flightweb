import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeHingeMeta,
  HINGE_CLAMP_DEG,
  HINGE_CLAMP_TRANSLATE_M,
} from '../src/layers/flights/aircraftFlaps.js';

test('hinge sanitizer keeps normal Airbus/Boeing panel ranges', () => {
  const meta = {
    panels: [
      { node: 'node31', maxDeg: 16, maxTranslate: 0, sign: -1 },
      { node: 'node85', maxDeg: 25, maxTranslate: 0.3726, sign: -1 },
    ],
  };
  const safe = sanitizeHingeMeta(meta);
  assert.equal(safe.frozen, false);
  assert.equal(safe.panels.length, 2);
  assert.equal(safe.panels[1].maxTranslate, 0.3726);
  assert.equal(safe.diagnostics.length, 0);
});

test('hinge sanitizer freezes a family with 158-degree pseudo-flaps', () => {
  // A332 的 flap-hinges.json 实测有 158.49–162.99° 的“襟翼”，这是
  // 识别到副翼/滑轨后的错误枢轴；必须整族冻结，不能只夹到 45° 后继续摆。
  const meta = {
    panels: [
      { node: 'node99', maxDeg: 34.606, maxTranslate: 0, sign: -1 },
      { node: 'node136', maxDeg: 158.49, maxTranslate: 0, sign: -1 },
      { node: 'node138', maxDeg: 160.49, maxTranslate: 0, sign: -1 },
    ],
  };
  const safe = sanitizeHingeMeta(meta);
  assert.equal(safe.frozen, true);
  assert.equal(safe.panels.length, 0);
  assert.equal(safe.originalPanelCount, 3);
  assert.equal(
    safe.diagnostics.filter((d) => d.reason === 'unsafe-range').length,
    2,
  );
});

test('hinge sanitizer caps isolated mild overshoot and bad nodes', () => {
  const meta = {
    panels: [
      { node: 'node1', maxDeg: 50, maxTranslate: 0.7, sign: 1 },
      { node: null, maxDeg: 20, maxTranslate: 0 },
    ],
  };
  const safe = sanitizeHingeMeta(meta);
  assert.equal(safe.frozen, false);
  assert.equal(safe.panels.length, 1);
  assert.equal(safe.panels[0].maxDeg, HINGE_CLAMP_DEG);
  assert.equal(safe.panels[0].maxTranslate, HINGE_CLAMP_TRANSLATE_M);
  assert.equal(safe.diagnostics[0].reason, 'missing-node');
});

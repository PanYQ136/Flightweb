import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MOBILE_MODEL_MAX,
  MODEL_READY_TIMEOUT_MS,
  MOBILE_MODEL_READY_TIMEOUT_MS,
  modelCapForTier,
  modelReadyTimeoutMs,
  fleetModelRegimeAllowed,
} from '../src/layers/flights/policy.js';

test('desktop GPU tier caps stay unchanged', () => {
  assert.equal(modelCapForTier('high', { mode: 'all' }), 350);
  assert.equal(modelCapForTier('medium', { mode: 'all' }), 150);
  assert.equal(modelCapForTier('low', { mode: 'all' }), 60);
  assert.equal(modelCapForTier('high', { mode: 'proximity' }), 150);
  assert.equal(modelCapForTier('medium', { mode: 'all', cockpit: true }), 60);
});

test('mobile fleet 3D budget is zero even when GPU name scores high/all mode', () => {
  assert.equal(MOBILE_MODEL_MAX, 0);
  assert.equal(modelCapForTier('high', { mobile: true, mode: 'all' }), 0);
  assert.equal(
    modelCapForTier('medium', { mobile: true, mode: 'proximity' }),
    0,
  );
  assert.equal(
    modelCapForTier('low', { mobile: true, mode: 'all', cockpit: true }),
    0,
  );
});

test('fleet 3D regime: desktop unchanged, mobile always off', () => {
  assert.equal(
    fleetModelRegimeAllowed({
      mobile: false,
      models3dEnabled: true,
      cameraHeightM: 5000,
    }),
    true,
  );
  assert.equal(
    fleetModelRegimeAllowed({
      mobile: false,
      models3dEnabled: false,
      cameraHeightM: 5000,
    }),
    false,
  );
  assert.equal(
    fleetModelRegimeAllowed({
      mobile: false,
      models3dEnabled: true,
      cameraHeightM: 800000,
    }),
    false,
  );
  assert.equal(
    fleetModelRegimeAllowed({
      mobile: false,
      models3dEnabled: true,
      cameraHeightM: Infinity,
    }),
    false,
  );
  for (const models3dEnabled of [true, false]) {
    assert.equal(
      fleetModelRegimeAllowed({
        mobile: true,
        models3dEnabled,
        cameraHeightM: 5000,
      }),
      false,
    );
    assert.equal(
      fleetModelRegimeAllowed({
        mobile: true,
        models3dEnabled,
        cameraHeightM: Infinity,
      }),
      false,
    );
  }
});

test('model-ready timeout is wider on mobile and slow networks', () => {
  assert.equal(MODEL_READY_TIMEOUT_MS, 15_000);
  assert.equal(MOBILE_MODEL_READY_TIMEOUT_MS, 45_000);
  assert.equal(modelReadyTimeoutMs(), 15_000);
  assert.equal(modelReadyTimeoutMs({ effectiveType: '4g' }), 15_000);
  assert.equal(modelReadyTimeoutMs({ effectiveType: '3g' }), 45_000);
  assert.equal(modelReadyTimeoutMs({ saveData: true }), 45_000);
  assert.equal(modelReadyTimeoutMs({ mobile: true }), 45_000);
});

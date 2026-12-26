import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MOBILE_MODEL_MAX,
  MODEL_READY_TIMEOUT_MS,
  MOBILE_MODEL_READY_TIMEOUT_MS,
  modelCapForTier,
  modelReadyTimeoutMs,
} from '../src/layers/flights/policy.js';

test('desktop GPU tier caps stay unchanged', () => {
  assert.equal(modelCapForTier('high', { mode: 'all' }), 350);
  assert.equal(modelCapForTier('medium', { mode: 'all' }), 150);
  assert.equal(modelCapForTier('low', { mode: 'all' }), 60);
  assert.equal(modelCapForTier('high', { mode: 'proximity' }), 150);
  assert.equal(modelCapForTier('medium', { mode: 'all', cockpit: true }), 60);
});

test('mobile cap stays small even when GPU name scores high/all mode', () => {
  assert.equal(MOBILE_MODEL_MAX, 24);
  assert.equal(modelCapForTier('high', { mobile: true, mode: 'all' }), 24);
  assert.equal(
    modelCapForTier('medium', { mobile: true, mode: 'proximity' }),
    24,
  );
  assert.equal(
    modelCapForTier('low', { mobile: true, mode: 'all', cockpit: true }),
    24,
  );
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

/**
 * Render-governor state machine (A-2 follow-up).
 *
 * The governor is the single owner of `scene.requestRenderMode`, so a bug here
 * can freeze the whole map. These cases lock the invariants that make it safe:
 *
 *  1. With on-demand rendering NOT authorised, the scene stays continuous for
 *     every hold combination — i.e. behaviour is identical to pre-governor.
 *     This is the zero-regression guarantee for the default profile.
 *  2. Authorising idle mode only goes idle when ZERO holds are registered.
 *  3. Holds are identity-keyed (a Set), so double-hold / double-release by the
 *     same owner cannot corrupt the mode.
 *  4. Entering idle renders exactly one settling frame.
 *  5. Pre-install calls are safe no-ops, so modules can call unconditionally.
 *
 * Run standalone:
 *   node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-render-governor.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  installRenderGovernor,
  uninstallRenderGovernor,
  setIdleModeEnabled,
  isIdleModeEnabled,
  holdContinuousRender,
  releaseContinuousRender,
  governorRequestRender,
  getRenderGovernorDiagnostics,
  _resetRenderGovernorForTest,
} from '../src/renderGovernor.js';

/** Minimal stand-in for `viewer.scene` — no real WebGL required. */
function makeViewer({ requestRenderMode = false } = {}) {
  const viewer = {
    renderCalls: 0,
    scene: {
      requestRenderMode,
      maximumRenderTimeChange: 0,
    },
  };
  viewer.scene.requestRender = () => {
    viewer.renderCalls++;
  };
  return viewer;
}

test('governor: pre-install calls are safe no-ops', () => {
  _resetRenderGovernorForTest();
  assert.doesNotThrow(() => holdContinuousRender('flights'));
  assert.doesNotThrow(() => releaseContinuousRender('flights'));
  assert.doesNotThrow(() => governorRequestRender('tick'));
  const d = getRenderGovernorDiagnostics();
  assert.equal(d.installed, false);
  assert.equal(d.mode, 'continuous');
  assert.equal(isIdleModeEnabled(), false);
  _resetRenderGovernorForTest();
});

test('governor: install throws without a scene', () => {
  _resetRenderGovernorForTest();
  assert.throws(() => installRenderGovernor(null), TypeError);
  assert.throws(() => installRenderGovernor({}), TypeError);
});

test('governor: default profile stays continuous for every hold combination', () => {
  // Invariant 1 — the zero-regression guarantee.
  _resetRenderGovernorForTest();
  const viewer = makeViewer({ requestRenderMode: false });
  installRenderGovernor(viewer);

  assert.equal(
    isIdleModeEnabled(),
    false,
    'install reads permission off the viewer',
  );
  assert.equal(
    viewer.scene.maximumRenderTimeChange,
    Infinity,
    'idle must not be broken by simulation-time auto-renders',
  );

  for (const holds of [
    [],
    ['flights'],
    ['flights', 'traffic', 'style-anim'],
    ['satellite'],
  ]) {
    _resetRenderGovernorForTest();
    const v = makeViewer({ requestRenderMode: false });
    installRenderGovernor(v);
    for (const h of holds) holdContinuousRender(h);
    releaseContinuousRender('nonexistent-owner');
    assert.equal(v.scene.requestRenderMode, false, `holds=${holds.join(',')}`);
    assert.equal(getRenderGovernorDiagnostics().mode, 'continuous');
  }
});

test('governor: authorising idle with zero holds goes idle and settles once', () => {
  // Invariants 2 + 4.
  _resetRenderGovernorForTest();
  const viewer = makeViewer({ requestRenderMode: false });
  installRenderGovernor(viewer);
  assert.equal(viewer.renderCalls, 0);

  setIdleModeEnabled(true);
  assert.equal(isIdleModeEnabled(), true);
  assert.equal(viewer.scene.requestRenderMode, true);
  assert.equal(getRenderGovernorDiagnostics().mode, 'idle');
  assert.equal(
    viewer.renderCalls,
    1,
    'exactly one settling frame on entering idle',
  );
});

test('governor: a hold forces continuous even when idle is authorised', () => {
  // Invariant 2, and the reason live traffic never freezes in on-demand mode.
  _resetRenderGovernorForTest();
  const viewer = makeViewer({ requestRenderMode: true });
  installRenderGovernor(viewer);
  assert.equal(getRenderGovernorDiagnostics().mode, 'idle');

  holdContinuousRender('flights');
  assert.equal(viewer.scene.requestRenderMode, false);
  assert.equal(getRenderGovernorDiagnostics().mode, 'continuous');

  releaseContinuousRender('flights');
  assert.equal(viewer.scene.requestRenderMode, true);
  assert.equal(getRenderGovernorDiagnostics().mode, 'idle');
});

test('governor: holds are identity-keyed, not counted', () => {
  // Invariant 3 — double hold/release by one owner cannot corrupt the mode.
  _resetRenderGovernorForTest();
  const viewer = makeViewer({ requestRenderMode: true });
  installRenderGovernor(viewer);

  holdContinuousRender('flights');
  holdContinuousRender('flights');
  holdContinuousRender('flights');
  assert.deepEqual(getRenderGovernorDiagnostics().holds, ['flights']);

  releaseContinuousRender('flights');
  assert.equal(
    viewer.scene.requestRenderMode,
    true,
    'one release drops the whole owner — a counter would have stuck at 2',
  );

  releaseContinuousRender('flights');
  releaseContinuousRender('flights');
  assert.equal(getRenderGovernorDiagnostics().mode, 'idle');
});

test('governor: revoking idle overrides every hold state', () => {
  _resetRenderGovernorForTest();
  const viewer = makeViewer({ requestRenderMode: true });
  installRenderGovernor(viewer);
  holdContinuousRender('traffic');
  releaseContinuousRender('traffic');
  assert.equal(viewer.scene.requestRenderMode, true);

  setIdleModeEnabled(false);
  assert.equal(viewer.scene.requestRenderMode, false);
  assert.equal(getRenderGovernorDiagnostics().mode, 'continuous');
});

test('governor: one-shot requests are recorded only while idle', () => {
  _resetRenderGovernorForTest();
  const viewer = makeViewer({ requestRenderMode: true });
  installRenderGovernor(viewer);

  governorRequestRender('layer-tick');
  let d = getRenderGovernorDiagnostics();
  assert.deepEqual(
    d.recentRequests.map((r) => r.reason),
    ['layer-tick'],
  );

  holdContinuousRender('flights');
  governorRequestRender('while-continuous');
  d = getRenderGovernorDiagnostics();
  assert.equal(
    d.recentRequests.some((r) => r.reason === 'while-continuous'),
    false,
    'continuous-mode requests are forwarded but not journalled',
  );
  assert.ok(viewer.renderCalls >= 2, 'requests still reach the scene');
});

test('governor: uninstall resets to the pre-install shape', () => {
  _resetRenderGovernorForTest();
  const viewer = makeViewer({ requestRenderMode: true });
  installRenderGovernor(viewer);
  holdContinuousRender('flights');

  uninstallRenderGovernor(viewer);
  const d = getRenderGovernorDiagnostics();
  assert.equal(d.installed, false);
  assert.deepEqual(d.holds, []);
  assert.equal(d.mode, 'continuous');
  assert.equal(isIdleModeEnabled(), false);

  // A stale uninstall (different viewer) must not clobber a live install.
  _resetRenderGovernorForTest();
  const a = makeViewer({ requestRenderMode: true });
  const b = makeViewer({ requestRenderMode: true });
  installRenderGovernor(a);
  uninstallRenderGovernor(b);
  assert.equal(getRenderGovernorDiagnostics().installed, true);
});

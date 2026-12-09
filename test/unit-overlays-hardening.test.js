import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as facade from '../src/overlays/worldOverlay.js';
import {
  normalizeOverlayEntry,
  selectBoundedOverlayCohort,
  paintLaneForOverlayEntry,
  isOverlayPointVisible,
  setOverlayEntries,
  upsertOverlayEntry,
  removeOverlayEntry,
  clearOverlaySource,
  destroyWorldOverlay,
  subscribeWorldOverlayActions,
  WORLD_OVERLAY_PAINT_LANES,
  AMBIENT_CARD_COLLISION_CAPACITY,
  WORLD_OVERLAY_OCCLUDER_SELECTORS,
} from '../src/overlays/worldOverlay.js';
import {
  altitudeScale,
  distanceScale,
  altitudeFade,
  distanceFade,
  measureOverlayEntry,
  placementVariants,
} from '../src/overlays/worldOverlayDraw.js';
import {
  WORLD_OVERLAY_STYLE,
  WORLD_OVERLAY_CARD_METRICS,
} from '../src/overlays/worldOverlayTokens.js';
import { state } from '../src/overlays/worldOverlay/state.js';
import { rebuildDirtySourceCohorts } from '../src/overlays/worldOverlay/cohorts.js';
import { activeLeaderAnimationCount } from '../src/overlays/worldOverlay/activity.js';
import { nowMs } from '../src/overlays/worldOverlayPrimitives.js';

const POS = { x: 1, y: 2, z: 3 };
const entry = (id, extra = {}) => ({ id, position: POS, ...extra });

// The host has no DOM in Node, so `initWorldOverlay` cannot run. Reset the
// shared container through the real destroy path (which must be DOM-safe) and
// then re-arm publishes for the test by clearing the post-destroy guard.
function resetHost() {
  destroyWorldOverlay();
  state._destroyed = false;
}

test('E-1/E-4: worldOverlay facade keeps its full public export surface', () => {
  const fns = [
    'paintLaneForOverlayEntry',
    'normalizeOverlayEntry',
    'selectBoundedOverlayCohort',
    'setOverlayEntries',
    'upsertOverlayEntry',
    'removeOverlayEntry',
    'clearOverlaySource',
    'setOverlaySourceVisible',
    'getOverlayPaintRect',
    'hitTestWorldOverlay',
    'getWorldOverlayDiagnostics',
    'isOverlayPointVisible',
    'subscribeWorldOverlayActions',
    'activateWorldOverlayAction',
    'initWorldOverlay',
    'destroyWorldOverlay',
  ];
  for (const name of fns) {
    assert.equal(typeof facade[name], 'function', `${name} must stay exported`);
  }
  assert.ok(Array.isArray(WORLD_OVERLAY_PAINT_LANES));
  assert.ok(Array.isArray(WORLD_OVERLAY_OCCLUDER_SELECTORS));
  assert.equal(typeof AMBIENT_CARD_COLLISION_CAPACITY, 'number');
});

test('E-1/E-4: host state is centralized in one container object', () => {
  assert.equal(typeof state, 'object');
  for (const key of [
    '_viewer',
    '_sources',
    '_domains',
    '_records',
    '_paintQueue',
    '_diagnostics',
    '_destroyed',
    '_frameStamp',
  ]) {
    assert.ok(key in state, `state.${key} must exist`);
  }
});

test('normalizeOverlayEntry normalizes the altitude/distance curves and animation fields', () => {
  const n = normalizeOverlayEntry('s', {
    id: 'x',
    position: POS,
    altitudeScale: {
      fullEnd: 1000,
      midEnd: 5000,
      end: 20000,
      midValue: 0.6,
      endValue: 0.2,
      smoothToMid: true,
    },
    distanceScale: { near: 100, nearValue: 2, far: 1000, farValue: 0.5 },
    leaderAnimationMs: 120,
    leaderAnimationStartedAt: 500,
    minAnchorSeparationPx: 40,
  });
  assert.deepEqual(n.altitudeScale, {
    fullEnd: 1000,
    midEnd: 5000,
    end: 20000,
    midValue: 0.6,
    endValue: 0.2,
    smoothToMid: true,
  });
  assert.deepEqual(n.distanceScale, {
    near: 100,
    nearValue: 2,
    far: 1000,
    farValue: 0.5,
  });
  assert.equal(n.leaderAnimationMs, 120);
  assert.equal(n.leaderAnimationStartedAt, 500);
  assert.equal(n.minAnchorSeparationPx, 40);

  const bad = normalizeOverlayEntry('s', {
    id: 'y',
    position: POS,
    altitudeScale: { fullEnd: 'nope' },
  });
  assert.equal(bad.altitudeScale, null);
});

test('paintLaneForOverlayEntry resolves the binding paint lanes', () => {
  const lane = (name) => WORLD_OVERLAY_PAINT_LANES.indexOf(name);
  assert.equal(
    paintLaneForOverlayEntry({ variant: 'tracked' }),
    lane('tracked'),
  );
  assert.equal(
    paintLaneForOverlayEntry({ variant: 'card' }),
    lane('ambient-card'),
  );
  assert.equal(
    paintLaneForOverlayEntry({ variant: 'label' }),
    lane('ambient-label'),
  );
  assert.equal(paintLaneForOverlayEntry({ selected: true }), lane('selected'));
  assert.equal(
    paintLaneForOverlayEntry({ variant: 'thumbnail' }),
    lane('thumbnail'),
  );
});

test('selectBoundedOverlayCohort keeps protected items beyond the ambient cap', () => {
  const protectedEntry = normalizeOverlayEntry(
    's',
    entry('p', { variant: 'card', protected: true, priority: 1 }),
  );
  const ambient = [];
  for (let i = 0; i < 10; i++) {
    ambient.push(
      normalizeOverlayEntry('s', entry(`a${i}`, { variant: 'card' })),
    );
  }
  const cohort = selectBoundedOverlayCohort([protectedEntry, ...ambient], 3);
  assert.ok(cohort.includes(protectedEntry));
  assert.ok(cohort.length <= 4);
});

test('isOverlayPointVisible honors viewport padding and horizon culling', () => {
  const viewport = { width: 800, height: 600 };
  const screen = { x: 100, y: 100 };
  assert.equal(isOverlayPointVisible({}, POS, screen, viewport, null), true);
  assert.equal(
    isOverlayPointVisible({}, POS, { x: -100, y: 100 }, viewport, null),
    false,
  );
  assert.equal(
    isOverlayPointVisible(
      { viewportPadding: 200 },
      POS,
      { x: -100, y: 100 },
      viewport,
      null,
    ),
    true,
  );
  assert.equal(isOverlayPointVisible({}, null, screen, viewport, null), false);
  const occluder = { isPointVisible: () => false };
  assert.equal(
    isOverlayPointVisible({}, POS, screen, viewport, occluder),
    false,
  );
  assert.equal(
    isOverlayPointVisible(
      { horizonCull: false },
      POS,
      screen,
      viewport,
      occluder,
    ),
    true,
  );
});

// D-8: the shared altitudeScale must equal the piecewise curve that used to be
// inlined in the projection hot path, for every normalized curve shape.
function referenceAltitudeScale(altitudeM, curve) {
  if (!curve || !Number.isFinite(altitudeM)) return 1;
  let factor = 1;
  if (altitudeM > curve.fullEnd) {
    if (altitudeM <= curve.midEnd) {
      const span = Math.max(1, curve.midEnd - curve.fullEnd);
      let progress = Math.max(
        0,
        Math.min(1, (altitudeM - curve.fullEnd) / span),
      );
      if (curve.smoothToMid)
        progress = progress * progress * (3 - 2 * progress);
      factor = 1 + (curve.midValue - 1) * progress;
    } else if (altitudeM >= curve.end) {
      factor = curve.endValue;
    } else {
      const progress =
        (altitudeM - curve.midEnd) / Math.max(1, curve.end - curve.midEnd);
      factor = curve.midValue + (curve.endValue - curve.midValue) * progress;
    }
  }
  return factor;
}

test('D-8: altitudeScale matches the former inline curve across altitudes', () => {
  const curves = [
    { fullEnd: 1000, midEnd: 5000, end: 20000, midValue: 0.6, endValue: 0.2 },
    {
      fullEnd: 1000,
      midEnd: 5000,
      end: 20000,
      midValue: 0.6,
      endValue: 0.2,
      smoothToMid: true,
    },
    { fullEnd: 0, midEnd: 0, end: 0, midValue: 1, endValue: 0.3 },
    { fullEnd: 500, midEnd: 5000, end: 5000, midValue: 0.8, endValue: 0.8 },
  ];
  const altitudes = [
    -10, 0, 500, 1000, 1500, 3000, 5000, 7000, 12000, 20000, 50000,
  ];
  for (const curve of curves) {
    for (const altitude of altitudes) {
      const actual = altitudeScale(altitude, curve);
      const expected = referenceAltitudeScale(altitude, curve);
      assert.ok(
        Math.abs(actual - expected) < 1e-12,
        `altitude ${altitude}: ${actual} !== ${expected}`,
      );
    }
  }
  assert.equal(altitudeScale(1000, null), 1);
  assert.equal(altitudeScale(Number.NaN, curves[0]), 1);
});

test('distanceScale / distanceFade / altitudeFade keep their shipped boundaries', () => {
  const curve = { near: 100, nearValue: 2, far: 1000, farValue: 0.5 };
  assert.equal(distanceScale(50, curve), 2);
  assert.equal(distanceScale(2000, curve), 0.5);
  assert.ok(Math.abs(distanceScale(550, curve) - 1.25) < 1e-12);
  assert.equal(distanceScale(100, null), 1);

  assert.equal(distanceFade(50, { minDistance: 100, maxDistance: 1000 }), 0);
  assert.equal(distanceFade(500, { minDistance: 0, maxDistance: 1000 }), 1);
  assert.equal(distanceFade(2000, { minDistance: 0, maxDistance: 1000 }), 0);

  assert.equal(altitudeFade(50, { minAltitude: 100 }), 0);
  assert.equal(altitudeFade(500, { fadeStart: 1000, fadeEnd: 2000 }), 1);
  assert.equal(altitudeFade(3000, { fadeStart: 1000, fadeEnd: 2000 }), 0);
});

test('D-7: measureOverlayEntry reads the single card-metrics constant source', () => {
  const ctx = { font: '', measureText: () => ({ width: 50 }) };
  const M = WORLD_OVERLAY_CARD_METRICS;

  const card = measureOverlayEntry(ctx, { variant: 'card', title: 'T' }, {});
  assert.equal(card.padX, M.cardPadX);
  assert.equal(card.padY, M.cardPadY);
  assert.equal(card.titleH, M.cardTitleH);
  assert.equal(card.lineH, M.cardLineH);

  const selected = measureOverlayEntry(
    ctx,
    { variant: 'card', selected: true, title: 'T' },
    {},
  );
  assert.equal(selected.padX, M.selectedPadX);
  assert.equal(selected.padY, M.selectedPadY);
  assert.equal(selected.titleH, M.selectedTitleH);
  assert.equal(selected.lineH, M.selectedLineH);

  const label = measureOverlayEntry(ctx, { variant: 'label', title: 'T' }, {});
  assert.equal(label.padX, M.labelPadX);
  assert.equal(label.padY, M.labelPadY);
  assert.equal(label.titleH, M.labelTitleH);

  const tracked = measureOverlayEntry(
    ctx,
    { variant: 'tracked', title: 'T' },
    {},
  );
  assert.equal(tracked.padX, M.trackedPadX);
  assert.equal(tracked.padY, M.trackedPadY);
  assert.equal(tracked.titleH, M.trackedTitleH);
  assert.equal(tracked.lineH, M.trackedLineH);

  assert.ok(Object.isFrozen(WORLD_OVERLAY_CARD_METRICS));
  assert.ok(Object.isFrozen(WORLD_OVERLAY_STYLE));
});

test('C-4: placementVariants reuses the caller buffer and its placement objects', () => {
  const out = [];
  const input = {
    anchorX: 100,
    anchorY: 100,
    width: 40,
    height: 20,
    viewportWidth: 800,
    viewportHeight: 600,
  };
  const returned = placementVariants(input, out);
  assert.equal(returned, out);
  assert.equal(out.length, 4);
  const firstObject = out[0];
  const firstRect = out[0].rect;
  placementVariants(input, out);
  assert.equal(out[0], firstObject);
  assert.equal(out[0].rect, firstRect);
  placementVariants({ ...input, verticalOnly: true }, out);
  assert.equal(out.length, 2);
});

test('A-4: destroy without a host arms the guard and releases every buffer', () => {
  destroyWorldOverlay();
  assert.equal(state._destroyed, true);
  setOverlayEntries('ghost', [entry('g')]);
  assert.equal(state._sources.has('ghost'), false);
  assert.equal(state._records.size, 0);
  assert.equal(state._paintItemPool.length, 0);
  assert.equal(state._paintRectPool.length, 0);
  assert.equal(state._paintQueue.length, 0);
});

test('A-4: destroy after pre-init buffering releases the buffered sources', () => {
  resetHost();
  setOverlayEntries('buf', [entry('b')]);
  assert.ok(state._sources.size > 0);
  assert.ok(state._sources.get('buf').entries.size > 0);
  destroyWorldOverlay();
  assert.equal(state._sources.size, 0);
  assert.equal(state._records.size, 0);
  assert.equal(state._destroyed, true);
});

test('C-6: publishes mark a per-source dirty flag; rebuild is incremental', () => {
  resetHost();
  setOverlayEntries('alpha', [entry('a', { variant: 'card' })]);
  setOverlayEntries('beta', [entry('b', { variant: 'card' })]);
  const alpha = state._sources.get('alpha');
  const beta = state._sources.get('beta');
  assert.equal(alpha.cohortsDirty, true);
  assert.equal(beta.cohortsDirty, true);
  assert.equal(alpha.cohortCount, 0);

  rebuildDirtySourceCohorts();
  assert.equal(alpha.cohortsDirty, false);
  assert.equal(beta.cohortsDirty, false);
  assert.ok(alpha.cohortCount >= 1);

  upsertOverlayEntry('alpha', entry('a2', { variant: 'card' }));
  assert.equal(alpha.cohortsDirty, true);
  assert.equal(beta.cohortsDirty, false);
  rebuildDirtySourceCohorts();
  assert.equal(alpha.cohortsDirty, false);
  destroyWorldOverlay();
});

test('C-15: leader animations are tracked incrementally and expire by end time', () => {
  resetHost();
  const now = nowMs();
  setOverlayEntries('anim', [
    entry('a', {
      variant: 'card',
      leaderAnimationMs: 100,
      leaderAnimationStartedAt: now - 50,
    }),
    entry('b', { variant: 'card' }),
  ]);
  const src = state._sources.get('anim');
  assert.equal(src.leaderAnims.size, 1);
  assert.equal(activeLeaderAnimationCount(now), 1);
  assert.equal(activeLeaderAnimationCount(now + 200), 0);
  destroyWorldOverlay();
});

test('C-15: upsert/remove/clear keep the animation index in sync', () => {
  resetHost();
  const now = nowMs();
  upsertOverlayEntry('anim', {
    id: 'a',
    position: POS,
    variant: 'card',
    leaderAnimationMs: 1000,
    leaderAnimationStartedAt: now,
  });
  const src = state._sources.get('anim');
  assert.equal(src.leaderAnims.size, 1);
  removeOverlayEntry('anim', 'a');
  assert.equal(src.leaderAnims.size, 0);

  upsertOverlayEntry('anim', {
    id: 'c',
    position: POS,
    variant: 'card',
    leaderAnimationMs: 1000,
    leaderAnimationStartedAt: now,
  });
  assert.equal(src.leaderAnims.size, 1);
  clearOverlaySource('anim');
  assert.equal(src.leaderAnims.size, 0);
  destroyWorldOverlay();
});

test('A-3: the accessible action bus subscribes and unsubscribes cleanly', () => {
  let received = 'unset';
  const unsubscribe = subscribeWorldOverlayActions((view) => {
    received = view;
  });
  assert.equal(received, null);
  assert.equal(typeof unsubscribe, 'function');
  unsubscribe();
});

/**
 * View/render performance-batch regression suite (C-1 / C-11 / C-12 / C-13 /
 * D-6 / D-9 / D-11 / D-12 / F-2).
 *
 * The frozen PRE-REFACTOR parity references live in
 * ./helpers/view-perf-reference.mjs (extracted verbatim from this file); the
 * randomized suites compare the refactored modules against those references
 * output-by-output.
 *
 * Run standalone:
 *   node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-view-perf.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  LabelArbiter,
  allocateLayerQuotas,
  normalizeAllocationStrategy,
  ALLOCATION_STRATEGIES,
} from '../src/view/labelArbiter.js';
import * as focus from '../src/view/focusDeemphasis.js';
import { selectModelEligible } from '../src/render/modelEligibility.js';
import { clamp, clamp01 } from '../src/geo/math.js';
import { rectsOverlap } from '../src/geo/rectOverlap.js';
import * as distance from '../src/geo/distance.js';
import * as geoDistance from '../src/geoDistance.js';
import { approxDistanceKm } from '../src/geo/approxDistance.js';
import {
  trackedModelZoomActive,
  TRACKED_MODEL_ENTER_ALT_M,
  TRACKED_MODEL_EXIT_ALT_M,
} from '../src/view/trackedModelRegime.js';
import { ReferenceLabelArbiter } from './helpers/view-perf-reference-label-arbiter.mjs';
import {
  referenceAllocateLayerQuotas,
  referenceNormalizeAllocationStrategy,
} from './helpers/view-perf-reference-label-helpers.mjs';
import { refFocus } from './helpers/view-perf-reference-focus.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Test logic (appended after the inlined reference implementations above).
// ─────────────────────────────────────────────────────────────────────────────

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, values) {
  return values[Math.floor(rng() * values.length)];
}

function projectRect(rect) {
  return rect ? { x: rect.x, y: rect.y, w: rect.w, h: rect.h } : null;
}

function projectEntry(entry) {
  return {
    key: entry.candidate.key,
    layerId: entry.candidate.layerId,
    corner: entry.placement.corner,
    rect: projectRect(entry.placement.rect),
    temporalAlpha: entry.temporalAlpha,
    selected: entry.selected,
  };
}

function projectGrouped(grouped) {
  return [...grouped.entries()]
    .map(([layerId, ids]) => [layerId, [...ids].sort()])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

function snapshotStates(arbiter) {
  const out = [];
  for (const state of arbiter.states.values()) {
    out.push({
      key: state.key,
      selected: state.selected,
      selectedAt: state.selectedAt,
      enterStartedAt: state.enterStartedAt,
      exitStartedAt: state.exitStartedAt,
      cooldownUntil: state.cooldownUntil,
      corner: state.corner,
      stateless: state.stateless,
      lastCandidateKey: state.lastCandidate?.key ?? null,
      lastPlacementCorner: state.lastPlacement?.corner ?? null,
      lastPlacementRect: projectRect(state.lastPlacement?.rect),
    });
  }
  return out;
}

function buildCohort(rng, pool, tick) {
  const candidates = [];
  for (const item of pool) {
    if (rng() < 0.15) continue;
    const clustered = rng() < 0.25;
    const baseX = clustered ? 100 : item.baseX;
    const baseY = clustered ? 100 : item.baseY;
    const make = (jitterScale) => {
      const placementCount = pick(rng, [0, 1, 1, 2, 2, 3, 4, 5]);
      const placements = [];
      for (let p = 0; p < placementCount; p++) {
        const broken = rng() < 0.08;
        placements.push({
          corner: pick(rng, ['above', 'below']),
          rect: {
            x: broken ? Number.NaN : baseX + (rng() - 0.5) * jitterScale,
            y: baseY + (rng() - 0.5) * jitterScale,
            w: rng() < 0.05 ? 0 : 20 + rng() * 40,
            h: 10 + rng() * 8,
          },
          leadFromX: rng() < 0.3 ? baseX : undefined,
          leadFromY: rng() < 0.3 ? baseY : undefined,
        });
      }
      const candidate = {
        key: item.key,
        layerId: item.layerId,
        sourceId: item.sourceId,
        priority: item.priority,
        keyholeAlpha: rng() < 0.08 ? 0 : item.alpha,
        centerDistance: item.centerDistance,
        stateless: item.stateless,
        placements,
      };
      if (rng() < 0.3) {
        candidate.screenX = baseX + (rng() - 0.5) * 10;
        candidate.screenY = baseY + (rng() - 0.5) * 10;
      }
      return candidate;
    };
    candidates.push(make(30));
    if (item.dup && rng() < 0.5) candidates.push(make(60));
  }
  return candidates;
}

function makePool(rng, count, layerCount) {
  const pool = [];
  for (let i = 0; i < count; i++) {
    pool.push({
      key: `k${i}`,
      layerId: `L${i % layerCount}`,
      sourceId: `src-${i}`,
      baseX: rng() * 600,
      baseY: rng() * 400,
      priority: pick(rng, [0, 0, 1, 2, 5, undefined]),
      alpha: pick(rng, [1, 0.999, 0.5, 0.13, 0.02]),
      centerDistance: rng() * 1000,
      stateless: rng() < 0.25,
      dup: rng() < 0.1,
    });
  }
  return pool;
}

function makeOptions(rng, layerCount) {
  const strategy = pick(rng, ['ELASTIC', 'WEIGHTED']);
  const capacity = Math.floor(rng() * 30);
  const layerWeights = {};
  for (let l = 0; l < layerCount; l++) {
    layerWeights[`L${l}`] = pick(rng, [0.2, 1, 2, -1, Number.NaN, undefined]);
  }
  const demandStyle = pick(rng, ['map', 'object', 'none']);
  let demandByLayer;
  if (demandStyle !== 'none') {
    const entries = [];
    for (let l = 0; l < layerCount; l++) {
      entries.push([`L${l}`, Math.floor(rng() * 20)]);
    }
    demandByLayer =
      demandStyle === 'map' ? new Map(entries) : Object.fromEntries(entries);
  }
  const limitsByLayer =
    rng() < 0.4
      ? new Map(
          Array.from({ length: layerCount }, (_, l) => [
            `L${l}`,
            1 + Math.floor(rng() * 8),
          ]),
        )
      : undefined;
  return {
    strategy,
    capacity,
    layerWeights,
    demandByLayer,
    limitsByLayer,
    preserveIncumbents: rng() < 0.7,
    collectDiagnostics: true,
  };
}

function compareSolvePair(ref, neu, candidates, options, now, label) {
  const c1 = globalThis.structuredClone(candidates);
  const c2 = globalThis.structuredClone(candidates);
  const d1 = ref.solve(c1, { ...options, now });
  const d2 = neu.solve(c2, { ...options, now });
  assert.deepStrictEqual(d2, d1, `${label}: diagnostics`);
  const renderLimits =
    options.limitsByLayer && rng01() < 0.5
      ? new Map(
          [...options.limitsByLayer.entries()].map(([k, v]) => [k, v + 2]),
        )
      : null;
  const e1 = ref
    .renderEntries(c1, now + 80, [], renderLimits)
    .map(projectEntry);
  const e2 = neu
    .renderEntries(c2, now + 80, [], renderLimits)
    .map(projectEntry);
  assert.deepStrictEqual(e2, e1, `${label}: renderEntries`);
  assert.deepStrictEqual(
    projectGrouped(neu.liveIdentities({ now: now + 80 })),
    projectGrouped(ref.liveIdentities({ now: now + 80 })),
    `${label}: liveIdentities`,
  );
  assert.deepStrictEqual(
    projectGrouped(neu.liveIdentities({ includeFading: false, now: now + 80 })),
    projectGrouped(ref.liveIdentities({ includeFading: false, now: now + 80 })),
    `${label}: liveIdentities(no fading)`,
  );
  assert.deepStrictEqual(
    [...neu.selectedKeys].sort(),
    [...ref.selectedKeys].sort(),
    `${label}: selectedKeys`,
  );
  assert.deepStrictEqual(
    snapshotStates(neu),
    snapshotStates(ref),
    `${label}: states`,
  );
}

// Deterministic auxiliary randomness for render-limit variation; seeded per
// scenario so failures reproduce exactly.
let _auxRng = mulberry32(1);
function rng01() {
  return _auxRng();
}

function runArbiterScenario(seed) {
  const rng = mulberry32(seed);
  _auxRng = mulberry32(seed ^ 0x9e3779b9);
  const layerCount = 1 + Math.floor(rng() * 3);
  const pool = makePool(rng, Math.floor(rng() * 45), layerCount);
  const options = makeOptions(rng, layerCount);
  const ref = new ReferenceLabelArbiter();
  const neu = new LabelArbiter();
  let now = 10000;
  const ticks = 4 + Math.floor(rng() * 4);
  for (let t = 0; t < ticks; t++) {
    const candidates = buildCohort(rng, pool, t);
    compareSolvePair(ref, neu, candidates, options, now, `seed=${seed} t=${t}`);
    now += 80 + Math.floor(rng() * 2600);
  }
}

test('C-1 parity: heap-based LabelArbiter.solve matches the legacy scan on 240 random cohorts', () => {
  for (let seed = 1; seed <= 240; seed++) runArbiterScenario(seed);
});

test('C-1 parity: hand-picked edge cohorts (ties, NaN anchors, duplicates, zero capacity)', () => {
  const tied = [];
  for (let i = 0; i < 30; i++) {
    tied.push({
      key: `t${i}`,
      layerId: 'L0',
      sourceId: i,
      priority: 1,
      keyholeAlpha: 1,
      placements: [],
    });
  }
  const blocked = [];
  for (let i = 0; i < 12; i++) {
    blocked.push({
      key: i < 6 ? `b${i}` : `b${i - 6}`,
      layerId: 'L0',
      sourceId: i,
      priority: i % 3,
      keyholeAlpha: 0.5,
      placements: [
        { corner: 'above', rect: { x: 50, y: 50, w: 30, h: 12 } },
        { corner: 'below', rect: { x: 52, y: 52, w: 30, h: 12 } },
      ],
    });
  }
  const mixed = [
    { key: 'z', layerId: 'A', keyholeAlpha: 1, priority: 0, placements: [] },
    { key: 'a', layerId: 'A', keyholeAlpha: 1, priority: 0, placements: [] },
    {
      key: 'm',
      layerId: 'B',
      keyholeAlpha: 0.999,
      priority: 0,
      stateless: true,
      placements: [{ corner: 'above', rect: { x: 0, y: 0, w: 10, h: 10 } }],
    },
    {
      key: 'n',
      layerId: 'B',
      keyholeAlpha: 0.125,
      priority: 0,
      placements: [{ corner: 'below', rect: { x: 200, y: 200, w: 10, h: 10 } }],
    },
  ];
  // One placeable anchor plus unplaceable candidates whose >4 placement lists
  // skip the dismissal mask: their spread stays +Infinity after the first
  // anchor, exercising the Inf-tie index ordering inside next().
  const infTies = [
    {
      key: 'anchor',
      layerId: 'L0',
      keyholeAlpha: 1,
      priority: 9,
      screenX: 0,
      screenY: 0,
      placements: [{ corner: 'above', rect: { x: -5, y: -5, w: 10, h: 10 } }],
    },
  ];
  for (let i = 0; i < 12; i++) {
    infTies.push({
      key: `inf-${i}`,
      layerId: 'L0',
      keyholeAlpha: 1,
      priority: 1,
      placements: Array.from({ length: 5 }, (_, p) => ({
        corner: 'above',
        rect: { x: Number.NaN, y: p * 100, w: 10, h: 10 },
      })),
    });
  }
  // Equal finite spread distances: key order must break the tie.
  const symmetric = [
    {
      key: 'anchor',
      layerId: 'L0',
      keyholeAlpha: 1,
      priority: 9,
      screenX: 0,
      screenY: 0,
      placements: [{ corner: 'above', rect: { x: -5, y: -5, w: 10, h: 10 } }],
    },
    {
      key: 'zz-right',
      layerId: 'L0',
      keyholeAlpha: 1,
      priority: 1,
      screenX: 500,
      screenY: 0,
      placements: [{ corner: 'above', rect: { x: 495, y: -5, w: 10, h: 10 } }],
    },
    {
      key: 'aa-left',
      layerId: 'L0',
      keyholeAlpha: 1,
      priority: 1,
      screenX: -500,
      screenY: 0,
      placements: [{ corner: 'above', rect: { x: -505, y: -5, w: 10, h: 10 } }],
    },
  ];
  const cases = [
    { candidates: [], options: { capacity: 5 } },
    { candidates: tied, options: { capacity: 0 } },
    { candidates: tied, options: { capacity: 10 } },
    { candidates: tied, options: { capacity: 10, strategy: 'WEIGHTED' } },
    { candidates: blocked, options: { capacity: 8 } },
    {
      candidates: blocked,
      options: { capacity: 8, preserveIncumbents: false },
    },
    { candidates: mixed, options: { capacity: 3 } },
    { candidates: infTies, options: { capacity: 6 } },
    { candidates: symmetric, options: { capacity: 3 } },
    {
      candidates: mixed,
      options: {
        capacity: 4,
        demandByLayer: new Map([['A', 1]]),
        limitsByLayer: new Map([['B', 1]]),
      },
    },
  ];
  for (const [index, testCase] of cases.entries()) {
    const ref = new ReferenceLabelArbiter();
    const neu = new LabelArbiter();
    let now = 5000;
    for (let t = 0; t < 5; t++) {
      compareSolvePair(
        ref,
        neu,
        testCase.candidates,
        testCase.options,
        now,
        `edge=${index} t=${t}`,
      );
      now += 900;
    }
  }
});

test('C-1 parity at load: 1200 candidates / 400 slots matches the legacy scan', () => {
  const rng = mulberry32(777);
  const candidates = [];
  for (let i = 0; i < 1200; i++) {
    candidates.push({
      key: `big-${i}`,
      layerId: `L${i % 4}`,
      sourceId: i,
      priority: i % 7,
      keyholeAlpha: pick(rng, [1, 0.5, 0.2]),
      centerDistance: rng() * 5000,
      placements: [
        {
          corner: pick(rng, ['above', 'below']),
          rect: { x: rng() * 3000, y: rng() * 2000, w: 40, h: 14 },
        },
      ],
    });
  }
  const options = {
    capacity: 400,
    strategy: 'WEIGHTED',
    layerWeights: { L0: 2, L1: 0.5 },
    preserveIncumbents: true,
  };
  const ref = new ReferenceLabelArbiter();
  const neu = new LabelArbiter();
  let now = 1000;
  for (let t = 0; t < 3; t++) {
    compareSolvePair(ref, neu, candidates, options, now, `load t=${t}`);
    now += 120;
  }
});

test('D-9 parity: allocateLayerQuotas wrapper matches the legacy standalone on 240 random demands', () => {
  for (let seed = 1; seed <= 240; seed++) {
    const rng = mulberry32(seed * 31 + 7);
    const layerCount = Math.floor(rng() * 7);
    const entries = [];
    for (let l = 0; l < layerCount; l++) {
      entries.push([
        rng() < 0.2 ? l : `layer-${l}`,
        pick(rng, [0, 1, 2, 5, 12, 40, -3, 2.7, Number.NaN]),
      ]);
    }
    const demand = rng() < 0.5 ? new Map(entries) : Object.fromEntries(entries);
    const capacity = pick(rng, [-5, 0, 1, 3, 10, 50, 1000, Number.NaN]);
    const strategy = pick(rng, [
      'ELASTIC',
      'WEIGHTED',
      'elastic',
      ' weighted ',
      'bogus',
      undefined,
    ]);
    const weights = {};
    for (const [layerId] of entries) {
      weights[layerId] = pick(rng, [0.1, 1, 3, -2, 0, Number.NaN]);
    }
    const q1 = referenceAllocateLayerQuotas(
      demand,
      capacity,
      strategy,
      weights,
    );
    const q2 = allocateLayerQuotas(demand, capacity, strategy, weights);
    assert.deepStrictEqual(
      [...q2.entries()],
      [...q1.entries()],
      `quota seed=${seed}`,
    );
  }
});

test('D-9: normalizeAllocationStrategy unchanged', () => {
  for (const value of [
    'ELASTIC',
    'weighted',
    ' Elastic ',
    '',
    null,
    undefined,
    'nope',
  ]) {
    assert.equal(
      normalizeAllocationStrategy(value),
      referenceNormalizeAllocationStrategy(value),
    );
    assert.equal(
      normalizeAllocationStrategy(value, 'WEIGHTED'),
      referenceNormalizeAllocationStrategy(value, 'WEIGHTED'),
    );
  }
  assert.deepEqual(ALLOCATION_STRATEGIES, ['ELASTIC', 'WEIGHTED']);
});

test('D-6: rectsOverlap matches the legacy arbiter formula for random rects', () => {
  const legacy = (a, b, padding) =>
    a.x < b.x + b.w + padding &&
    a.x + a.w + padding > b.x &&
    a.y < b.y + b.h + padding &&
    a.y + a.h + padding > b.y;
  const rng = mulberry32(4242);
  for (let i = 0; i < 2000; i++) {
    const rect = () => ({
      x: (rng() - 0.5) * 200,
      y: (rng() - 0.5) * 200,
      w: rng() * 60 - 10,
      h: rng() * 60 - 10,
    });
    const a = rect();
    const b = rect();
    const padding = pick(rng, [0, 4, 7, -2]);
    assert.equal(
      rectsOverlap(a.x, a.y, a.w, a.h, b.x, b.y, b.w, b.h, padding),
      legacy(a, b, padding),
      `rect case ${i}`,
    );
  }
  assert.equal(
    rectsOverlap(0, 0, 10, 10, undefined, undefined, undefined, undefined, 4),
    false,
  );
});

test('D-11: unified distance module keeps exact and approximate semantics', () => {
  assert.equal(geoDistance.greatCircleKm, distance.greatCircleKm);
  assert.equal(geoDistance.isGeoPoint, distance.isGeoPoint);
  assert.equal(geoDistance.EARTH_RADIUS_KM, distance.EARTH_RADIUS_KM);
  assert.equal(approxDistanceKm, distance.approxDistanceKm);

  const equatorDeg = distance.greatCircleKm(
    { lat: 0, lon: 0 },
    { lat: 0, lon: 1 },
  );
  const expected = 2 * 6371.0088 * Math.asin(Math.sin((1 * Math.PI) / 180 / 2));
  assert.ok(Math.abs(equatorDeg - expected) < 1e-9);
  assert.equal(
    distance.greatCircleKm({ lat: 91, lon: 0 }, { lat: 0, lon: 0 }),
    Number.POSITIVE_INFINITY,
  );
  assert.equal(
    distance.greatCircleKm(null, { lat: 0, lon: 0 }),
    Number.POSITIVE_INFINITY,
  );
  assert.equal(
    distance.greatCircleKm(
      { lat: 24.5, lon: 118.1 },
      { lat: 24.5, lon: 118.1 },
    ),
    0,
  );

  const legacyApprox = (lat1, lon1, lat2, lon2) => {
    const dLat = (lat2 - lat1) * 111.32;
    let dLonDeg = lon2 - lon1;
    dLonDeg -= 360 * Math.round(dLonDeg / 360);
    const dLon =
      dLonDeg * 111.32 * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
    return Math.hypot(dLat, dLon);
  };
  const rng = mulberry32(99);
  for (let i = 0; i < 500; i++) {
    const lat1 = (rng() - 0.5) * 180;
    const lon1 = (rng() - 0.5) * 360;
    const lat2 = (rng() - 0.5) * 180;
    const lon2 = (rng() - 0.5) * 360;
    assert.equal(
      distance.approxDistanceKm(lat1, lon1, lat2, lon2),
      legacyApprox(lat1, lon1, lat2, lon2),
    );
  }
  assert.equal(distance.approxDistanceKm(0, 179.5, 0, -179.5), 111.32);
});

test('D-12: shared clamp/clamp01 keep the legacy semantics (NaN propagates)', () => {
  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(clamp(-5, 0, 1), 0);
  assert.equal(clamp(0.3, 0, 1), 0.3);
  assert.ok(Number.isNaN(clamp(Number.NaN, 0, 1)));
  assert.equal(clamp01(2), 1);
  assert.equal(clamp01(-2), 0);
  assert.equal(clamp01(0.42), 0.42);
  assert.ok(Number.isNaN(clamp01(Number.NaN)));
});

test('C-13: selectModelEligible matches the legacy per-call-closure version', () => {
  const legacySelect = (candidates, { cap, addDistSq, isModeled }) => {
    const eligible = new Set();
    const passes = [
      (onScreen, modeled) => onScreen && modeled,
      (onScreen, modeled, inAdd) => onScreen && inAdd,
      (onScreen, modeled) => !onScreen && modeled,
      (onScreen, modeled, inAdd) => !onScreen && inAdd,
    ];
    for (const admit of passes) {
      for (const [id, distanceSq, onScreen] of candidates) {
        if (eligible.size >= cap) return eligible;
        if (eligible.has(id)) continue;
        if (admit(onScreen, isModeled(id), distanceSq <= addDistSq))
          eligible.add(id);
      }
    }
    return eligible;
  };
  const rng = mulberry32(31337);
  for (let seed = 0; seed < 200; seed++) {
    const count = Math.floor(rng() * 40);
    const modeled = new Set();
    const candidates = [];
    for (let i = 0; i < count; i++) {
      const id = `c${i}`;
      if (rng() < 0.4) modeled.add(id);
      candidates.push([id, rng() * 1e8, rng() < 0.5]);
    }
    candidates.sort((a, b) => a[1] - b[1]);
    const options = {
      cap: Math.floor(rng() * 25),
      addDistSq: rng() * 1e8,
      isModeled: (id) => modeled.has(id),
    };
    assert.deepStrictEqual(
      [...selectModelEligible(candidates, options)].sort(),
      [...legacySelect(candidates, options)].sort(),
      `eligibility seed=${seed}`,
    );
  }
});

test('F-2: tracked model regime keeps the owner-ruled enter/exit hysteresis', () => {
  assert.equal(TRACKED_MODEL_ENTER_ALT_M, 150000);
  assert.equal(TRACKED_MODEL_EXIT_ALT_M, 172500);
  assert.equal(trackedModelZoomActive(149999, false), true);
  assert.equal(trackedModelZoomActive(150000, false), false);
  assert.equal(trackedModelZoomActive(172499, true), true);
  assert.equal(trackedModelZoomActive(172500, true), false);
  assert.equal(trackedModelZoomActive(160000, false), false);
  assert.equal(trackedModelZoomActive(160000, true), true);
  assert.equal(trackedModelZoomActive(Number.NaN, true), false);
  assert.equal(trackedModelZoomActive(Number.POSITIVE_INFINITY, false), false);
});

// ── C-11 / C-12 focus parity ─────────────────────────────────────────────────
// Both implementations call Cesium.SceneTransforms.worldToWindowCoordinates;
// stub it once with a deterministic per-position projection so the full
// advance path runs headless. Camera distances use REAL Cartesian3 math.

const _testProjection = new WeakMap();
const _originalWorldToWindow = Cesium.SceneTransforms.worldToWindowCoordinates;
Cesium.SceneTransforms.worldToWindowCoordinates = (
  scene,
  cartesian,
  result,
) => {
  const screen = _testProjection.get(cartesian);
  if (!screen || !result) return undefined;
  result.x = screen.x;
  result.y = screen.y;
  return result;
};

const FOCUS_DEFAULTS = {
  paddingPx: 18,
  dimFloor: 0.25,
  nearerBehavior: 'allow',
  hysteresisPx: 6,
  distanceHysteresisRatio: 0.08,
  attackMs: 300,
  releaseMs: 600,
  writeEpsilon: 0.005,
};

function runFocusScenario(seed) {
  const rng = mulberry32(seed * 101 + 11);
  refFocus.resetFocusDeemphasisParams();
  focus.setFocusDeemphasisParams(FOCUS_DEFAULTS);
  refFocus.clearFocusTarget();
  focus.clearFocusTarget();

  const overrides =
    rng() < 0.5
      ? {
          paddingPx: rng() * 30,
          dimFloor: 0.05 + rng() * 0.5,
          nearerBehavior: pick(rng, ['allow', 'dim', 'partial']),
          hysteresisPx: rng() * 12,
          distanceHysteresisRatio: rng() * 0.5,
          attackMs: rng() * 600,
          releaseMs: rng() * 900,
          writeEpsilon: rng() * 0.02,
        }
      : undefined;

  const camera = {
    positionWC: new Cesium.Cartesian3(
      rng() * 1e6 - 5e5,
      rng() * 1e6 - 5e5,
      6_400_000 + rng() * 1e6,
    ),
  };
  const targetPosition = new Cesium.Cartesian3(
    camera.positionWC.x + (rng() - 0.5) * 2e5,
    camera.positionWC.y + (rng() - 0.5) * 2e5,
    6_378_137 + rng() * 2000,
  );
  _testProjection.set(targetPosition, {
    x: 400 + rng() * 200,
    y: 300 + rng() * 100,
  });
  const scene = { frameState: { frameNumber: 7 } };
  const publishInput = {
    ownerLayer: 'flights',
    id: 'T1',
    scene,
    camera,
    displayPosition: targetPosition,
    widthPx: 12 + rng() * 30,
    heightPx: 12 + rng() * 30,
    params: overrides,
  };
  const t1 = refFocus.publishFocusTargetFromCachedPosition(publishInput);
  const t2 = focus.publishFocusTargetFromCachedPosition(publishInput);
  assert.deepStrictEqual(t2, t1, `focus publish seed=${seed}`);

  const spriteCount = 8;
  const sprites1 = Array.from({ length: spriteCount }, () => ({}));
  const sprites2 = Array.from({ length: spriteCount }, () => ({}));
  const halfWidths = Array.from({ length: spriteCount }, () => rng() * 14);
  const halfHeights = Array.from({ length: spriteCount }, () => rng() * 14);
  let now = 5000;
  for (let tick = 0; tick < 30; tick++) {
    for (let s = 0; s < spriteCount; s++) {
      // Sprites placed along the camera→target line at ratios that straddle
      // the hysteresis band, plus screen positions in/out of the focus rect.
      const ratio = pick(rng, [
        0.5,
        0.92,
        0.99,
        1 - 0.08,
        1,
        1 + 0.08,
        1.01,
        1.2,
        2,
      ]);
      const direction = Cesium.Cartesian3.subtract(
        targetPosition,
        camera.positionWC,
        new Cesium.Cartesian3(),
      );
      const position = Cesium.Cartesian3.add(
        camera.positionWC,
        Cesium.Cartesian3.multiplyByScalar(
          direction,
          ratio,
          new Cesium.Cartesian3(),
        ),
        new Cesium.Cartesian3(),
      );
      const inside = rng() < 0.6;
      const screenX = inside
        ? t1.screenRect.left + 5
        : t1.screenRect.right + 50;
      const screenY = inside
        ? t1.screenRect.top + 5
        : t1.screenRect.bottom + 50;
      if (rng() < 0.9)
        _testProjection.set(position, { x: screenX, y: screenY });
      else _testProjection.delete(position);
      const useNullPosition = rng() < 0.05;
      const r1 = refFocus.advanceProjectedSpriteFocus(
        sprites1[s],
        useNullPosition ? null : position,
        scene,
        camera,
        now,
        t1,
        overrides,
        halfWidths[s],
        halfHeights[s],
      );
      const r2 = focus.advanceProjectedSpriteFocus(
        sprites2[s],
        useNullPosition ? null : position,
        scene,
        camera,
        now,
        t2,
        overrides,
        halfWidths[s],
        halfHeights[s],
      );
      assert.deepStrictEqual(
        { ...r2 },
        { ...r1 },
        `focus seed=${seed} tick=${tick} sprite=${s}`,
      );
    }
    now += 40 + Math.floor(rng() * 160);
  }
  // Relaxation tail with the target cleared.
  refFocus.clearFocusTarget('flights', 'T1');
  focus.clearFocusTarget('flights', 'T1');
  for (let tick = 0; tick < 12; tick++) {
    for (let s = 0; s < spriteCount; s++) {
      const position = new Cesium.Cartesian3(
        camera.positionWC.x + 1000 * (s + 1),
        camera.positionWC.y,
        6_378_137,
      );
      _testProjection.set(position, { x: 900, y: 700 });
      const r1 = refFocus.advanceProjectedSpriteFocus(
        sprites1[s],
        position,
        scene,
        camera,
        now,
        null,
        overrides,
      );
      const r2 = focus.advanceProjectedSpriteFocus(
        sprites2[s],
        position,
        scene,
        camera,
        now,
        null,
        overrides,
      );
      assert.deepStrictEqual(
        { ...r2 },
        { ...r1 },
        `focus relax ${seed}/${tick}/${s}`,
      );
    }
    now += 120;
  }
}

test('C-11/C-12 parity: focus advance path matches the legacy implementation', () => {
  try {
    for (let seed = 1; seed <= 60; seed++) runFocusScenario(seed);
  } finally {
    Cesium.SceneTransforms.worldToWindowCoordinates = _originalWorldToWindow;
    refFocus.resetFocusDeemphasisParams();
    focus.setFocusDeemphasisParams(FOCUS_DEFAULTS);
    refFocus.clearFocusTarget();
    focus.clearFocusTarget();
  }
});

test('C-12: repeated identical overrides resolve to stable tuning values', () => {
  const overrides = { dimFloor: 0.4, attackMs: 120 };
  const before = focus.getFocusDeemphasisParams();
  const sprite = {};
  const camera = { positionWC: new Cesium.Cartesian3(0, 0, 6_400_000) };
  const position = new Cesium.Cartesian3(1000, 0, 6_378_137);
  const target = {
    ownerLayer: 'flights',
    id: 'X',
    screenRect: { left: 0, top: 0, right: 100, bottom: 100 },
    paddingPx: 18,
    cameraDistance: 100000,
    frameNumber: 1,
  };
  _testProjection.set(position, { x: 50, y: 50 });
  const saved = Cesium.SceneTransforms.worldToWindowCoordinates;
  Cesium.SceneTransforms.worldToWindowCoordinates = (
    scene,
    cartesian,
    result,
  ) => {
    const screen = _testProjection.get(cartesian);
    if (!screen || !result) return undefined;
    result.x = screen.x;
    result.y = screen.y;
    return result;
  };
  try {
    let now = 1000;
    let last = null;
    for (let i = 0; i < 20; i++) {
      const r = focus.advanceProjectedSpriteFocus(
        sprite,
        position,
        {},
        camera,
        now,
        target,
        overrides,
      );
      if (last !== null) assert.equal(r.factor >= 0.4, true);
      last = r.factor;
      now += 80;
    }
    assert.equal(focus.getFocusDeemphasisParams(), before);
  } finally {
    Cesium.SceneTransforms.worldToWindowCoordinates = saved;
    focus.setFocusDeemphasisParams(FOCUS_DEFAULTS);
  }
});

test('focus evidence seam and nearFarScalar remain intact', () => {
  assert.equal(focus.focusNowMs(123), 123);
  assert.equal(focus.setFocusEvidenceNowMs(500), 500);
  assert.equal(focus.focusNowMs(123), 500);
  assert.equal(focus.advanceFocusEvidenceNowMs(25), 525);
  assert.equal(focus.setFocusEvidenceNowMs(Number.NaN), null);
  assert.equal(focus.focusNowMs(123), 123);
  const scalar = { near: 100, nearValue: 1, far: 10000, farValue: 0.2 };
  assert.equal(focus.nearFarScalarValueAtDistance(scalar, 100), 1);
  assert.ok(
    Math.abs(focus.nearFarScalarValueAtDistance(scalar, 10000) - 0.2) < 1e-12,
  );
  assert.equal(focus.nearFarScalarValueAtDistance(null, 500), 1);
  const mid = focus.nearFarScalarValueAtDistance(scalar, 1000);
  assert.ok(mid > 0.2 && mid < 1);
});


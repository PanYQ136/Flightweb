import test from 'node:test';
import assert from 'node:assert/strict';
import {
  liftKindOfChannel,
  liftNodeSafety,
  spoilerNodeSafety,
  gearNodeSafety,
  trackStartDeltaDeg,
  trackTranslationRangeM,
} from '../src/layers/flights/poseSafety.js';
import { buildPoseSpinners } from '../src/layers/flights/aircraftPoseSpinners.js';
import {
  nearGearHideNodes,
  nearSpinnerPreferSlowKinds,
} from '../src/layers/flights/assets/nearAssets.js';

test('lift channel classifier distinguishes flaps, slats and non-lift channels', () => {
  assert.equal(
    liftKindOfChannel('custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_06'),
    'flaps',
  );
  assert.equal(liftKindOfChannel('custom_anim_SLATS'), 'slats');
  assert.equal(
    liftKindOfChannel('custom_anim_GEAR_ANIMATION_POSITION_2_05'),
    null,
  );
});

test('lift node gate rejects 133-degree pseudo-flaps and 107-degree pseudo-slats', () => {
  assert.deepEqual(liftNodeSafety('flaps', 133, 0), {
    safe: false,
    reason: 'travel',
  });
  assert.deepEqual(liftNodeSafety('slats', 107, 0), {
    safe: false,
    reason: 'travel',
  });
  assert.deepEqual(liftNodeSafety('flaps', 25, 0), {
    safe: true,
    reason: null,
  });
  assert.deepEqual(liftNodeSafety('slats', 25, 0), {
    safe: true,
    reason: null,
  });
});

test('lift node gate rejects rest-orientation mismatch before animation', () => {
  assert.equal(liftNodeSafety('flaps', 25, 12).reason, 'rest');
  assert.equal(liftNodeSafety('slats', 25, 16).reason, 'rest');
  assert.equal(liftNodeSafety('slats', 25, 12).safe, true);
});

test('spoiler start pose gate catches channels that begin deployed', () => {
  const rest = [0, 0, 0, 1];
  const half22 = Math.SQRT1_2;
  const q45 = [Math.sin(Math.PI / 8), 0, 0, Math.cos(Math.PI / 8)];
  assert.ok(
    Math.abs(
      trackStartDeltaDeg({ rotation: { keys: [[0, ...q45]] } }, rest) - 45,
    ) < 1e-6,
  );
  assert.equal(
    trackStartDeltaDeg({ rotation: { keys: [[0, ...rest]] } }, rest),
    0,
  );
  assert.equal(trackStartDeltaDeg({ rotation: { keys: [] } }, rest), null);
  assert.equal(trackStartDeltaDeg(null, rest), null);
  // e170/e190 的实测起点在 45–57°，远高于 10° 门限。
  assert.ok(
    trackStartDeltaDeg(
      { rotation: { keys: [[0, half22, 0, half22, 0.5]] } },
      rest,
    ) > 10,
  );
});

test('spoiler and gear gates allow normal travel but reject gross translation', () => {
  assert.equal(spoilerNodeSafety(60, 0.1).safe, true);
  assert.equal(spoilerNodeSafety(100, 0).reason, 'travel');
  assert.equal(spoilerNodeSafety(60, 0.6).reason, 'translate');
  assert.equal(gearNodeSafety(190, 2.5, 0).safe, true);
  assert.equal(gearNodeSafety(190, 5, 0).reason, 'translate');
  assert.equal(gearNodeSafety(250, 1, 0).reason, 'travel');
});

test('track translation range measures max displacement from the first key', () => {
  const tracks = {
    translation: {
      keys: [
        [0, 0, 0, 0],
        [1, 0.3, -0.4, 0],
        [2, 0, 0, 0.5],
      ],
    },
  };
  assert.equal(trackTranslationRangeM(tracks), 0.5);
  assert.equal(trackTranslationRangeM({}), 0);
  assert.equal(trackTranslationRangeM(null), 0);
});

test('spinner dedup keeps the real DHC6 prop geometry channel when asked to prefer slow', () => {
  const blurNode = { name: 'PropSpin_L' };
  const slowNode = { name: 'Propellers_L' };
  const anims = [
    {
      name: 'PropBlur_L',
      tmax: 4,
      nodes: [{ node: blurNode, tracks: {}, rest: {} }],
    },
    {
      name: 'PropSlow_L',
      tmax: 4,
      nodes: [{ node: slowNode, tracks: {}, rest: {} }],
    },
  ];
  const defaultOut = buildPoseSpinners(anims);
  assert.deepEqual(
    defaultOut.spinners.map((s) => s.name),
    ['PropBlur_L'],
  );
  const dhc6Out = buildPoseSpinners(anims, { preferSlowKinds: ['prop'] });
  assert.deepEqual(
    dhc6Out.spinners.map((s) => s.name),
    ['PropSlow_L'],
  );
  assert.equal(dhc6Out.spinners[0].slow, true);
  assert.ok(
    dhc6Out.spinnerDropped.some(
      (d) => d.name === 'PropBlur_L' && d.why === 'prefer-slow',
    ),
  );
  assert.deepEqual(nearGearHideNodes('dhc6'), [
    'Struts.Main',
    'Wheel.L',
    'Wheel.R',
    'Wheel.Front',
    'Struts.Front',
  ]);
  assert.deepEqual(nearSpinnerPreferSlowKinds('dhc6'), ['prop']);
});

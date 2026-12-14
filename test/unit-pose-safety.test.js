import test from 'node:test';
import assert from 'node:assert/strict';
import {
  liftKindOfChannel,
  liftNodeSafety,
  spoilerNodeSafety,
  gearNodeSafety,
  trackTranslationRangeM,
} from '../src/layers/flights/poseSafety.js';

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

test('spoiler and gear gates allow normal travel but reject gross translation', () => {
  assert.equal(spoilerNodeSafety(60, 0.1).safe, true);
  assert.equal(spoilerNodeSafety(130, 0).reason, 'travel');
  assert.equal(spoilerNodeSafety(60, 2).reason, 'translate');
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

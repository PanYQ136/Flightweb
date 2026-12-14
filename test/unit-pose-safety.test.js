import test from 'node:test';
import assert from 'node:assert/strict';
import {
  liftKindOfChannel,
  liftNodeSafety,
  spoilerNodeSafety,
  gearNodeSafety,
  gearAxisSafety,
  trackRotationAxis,
  trackStartDeltaDeg,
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

test('gear axis gate rejects yaw/roll swings but allows lateral retraction', () => {
  // 90° 绕 X（横向）：真起落架收放
  const lateral = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
  const axis = trackRotationAxis({
    rotation: {
      keys: [
        [0, 0, 0, 0, 1],
        [1, ...lateral],
      ],
    },
  });
  assert.ok(Math.abs(axis[0] - 1) < 1e-6);
  assert.deepEqual(gearAxisSafety(axis, 90, false), {
    safe: true,
    reason: null,
  });
  // 90° 绕 Y（垂直）：腿会横扫机身
  const yaw = trackRotationAxis({
    rotation: {
      keys: [
        [0, 0, 0, 0, 1],
        [1, 0, Math.SQRT1_2, 0, Math.SQRT1_2],
      ],
    },
  });
  assert.deepEqual(gearAxisSafety(yaw, 90, false), {
    safe: false,
    reason: 'axis-yaw',
  });
  // 90° 绕 Z（前后）：腿像螺旋桨一样滚
  const roll = trackRotationAxis({
    rotation: {
      keys: [
        [0, 0, 0, 0, 1],
        [1, 0, 0, Math.SQRT1_2, Math.SQRT1_2],
      ],
    },
  });
  assert.deepEqual(gearAxisSafety(roll, 90, false), {
    safe: false,
    reason: 'axis-roll',
  });
  // 舱门允许任意轴；微小调整不判轴
  assert.equal(gearAxisSafety(yaw, 90, true).safe, true);
  assert.equal(gearAxisSafety(yaw, 10, false).safe, true);
  assert.equal(gearAxisSafety(null, 90, false).reason, 'axis-unknown');
});

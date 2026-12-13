import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRetargetMap } from '../src/layers/flights/aircraftPoseCore.js';

function modelWithNodes(names) {
  const nodes = names.map((name) => ({ _name: name }));
  const byName = new Map(names.map((name) => [name, { matrix: null, name }]));
  return {
    sceneGraph: { _runtimeNodes: nodes },
    getNode: (name) => byName.get(name) || null,
  };
}

test('pose retarget keeps exact production node names instead of shifting by index', () => {
  const model = modelWithNodes([
    'node70_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001',
    'node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001',
  ]);
  const poses = {
    anims: {
      GEAR_left: {
        nodes: {
          'node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001': {},
        },
      },
    },
  };
  const map = buildRetargetMap(model, poses);
  assert.equal(
    map.get('node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001'),
    'node71_anim_custom_anim_GEAR_ANIMATION_POSITION_1_04.001',
    '同名节点被重排到 node70 会让起落架常驻 90°~180° 错位',
  );
});

test('pose retarget still pairs renamed nodes by semantic base and variant', () => {
  const model = modelWithNodes([
    'node39_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11',
    'node40_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12',
  ]);
  const poses = {
    anims: {
      FLAPS: {
        nodes: {
          node11_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11: {},
          node12_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12: {},
        },
      },
    },
  };
  const map = buildRetargetMap(model, poses);
  assert.equal(
    map.get('node11_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11'),
    'node39_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_11',
  );
  assert.equal(
    map.get('node12_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12'),
    'node40_anim_custom_anim_TRAILING_EDGE_FLAPS_LEFT_12',
  );
});

test('pose retarget never assigns one production node to two source nodes', () => {
  const model = modelWithNodes([
    'node1_anim_custom_anim_SPOILERS_LEFT_04',
    'node2_anim_custom_anim_SPOILERS_LEFT_04',
  ]);
  const poses = {
    anims: {
      LEFT: { nodes: { node1_anim_custom_anim_SPOILERS_LEFT_04: {} } },
      RIGHT: { nodes: { node2_anim_custom_anim_SPOILERS_LEFT_04: {} } },
    },
  };
  const map = buildRetargetMap(model, poses);
  const targets = new Set([...map.values()]);
  assert.equal(targets.size, 2);
});

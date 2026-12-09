/**
 * R10 单测：俯视第二触发状态机（pitch 门 + 10% 迟滞），不改 VIEW3D_ALT_M。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIEW3D_ALT_M,
  VIEW3D_TOPDOWN_ALT_M,
  VIEW3D_TOPDOWN_PITCH_DEG,
  view3dNext,
  view3dTopdownNext,
} from '../src/layers/flights/policy.js';

test('R10 原海拔阈值未被改动', () => {
  assert.equal(VIEW3D_ALT_M, 9144);
  assert.equal(view3dNext(false, 8000), true);
  assert.equal(view3dNext(false, 20000), false);
});

test('R10 俯视触发：pitch ≤ −60° 且海拔进入带', () => {
  assert.equal(VIEW3D_TOPDOWN_PITCH_DEG, -60);
  assert.equal(view3dTopdownNext(false, 200000, -90), true);
  assert.equal(view3dTopdownNext(false, 260000, -70), true);
});

test('R10 非俯视不参与第二触发', () => {
  assert.equal(view3dTopdownNext(false, 100000, -45), false);
  assert.equal(view3dTopdownNext(true, 100000, 0), false);
});

test('R10 迟滞带内保持 prev，带外退出', () => {
  const enter = VIEW3D_TOPDOWN_ALT_M * 0.9;
  const exit = VIEW3D_TOPDOWN_ALT_M * 1.1;
  assert.equal(view3dTopdownNext(false, enter + 1, -90), false);
  assert.equal(view3dTopdownNext(true, enter + 1, -90), true);
  assert.equal(view3dTopdownNext(true, exit - 1, -90), true);
  assert.equal(view3dTopdownNext(true, exit + 1, -90), false);
});

test('R10 非法输入安全回落 false', () => {
  assert.equal(view3dTopdownNext(true, NaN, -90), false);
  assert.equal(view3dTopdownNext(true, 100000, NaN), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIEW3D_ALT_M,
  VIEW3D_HYSTERESIS,
  view3dNext,
} from '../src/layers/flights/policy.js';

/* R4-1 阈值进入/退出：±10% 缓冲带外才翻转。 */
test('R4 view3d enters below and exits above the hysteresis band', () => {
  const enter = VIEW3D_ALT_M * (1 - VIEW3D_HYSTERESIS);
  const exit = VIEW3D_ALT_M * (1 + VIEW3D_HYSTERESIS);
  assert.equal(view3dNext(false, enter), true);
  assert.equal(view3dNext(false, enter - 1), true);
  assert.equal(view3dNext(true, exit), false);
  assert.equal(view3dNext(true, exit + 1), false);
  assert.equal(view3dNext(false, Infinity), false);
  assert.equal(view3dNext(false, NaN), false);
});

/* R4-2 缓冲带内保持上一状态（悬停不横跳）。 */
test('R4 view3d holds state inside the band', () => {
  const mid = VIEW3D_ALT_M;
  assert.equal(view3dNext(true, mid), true);
  assert.equal(view3dNext(false, mid), false);
  assert.equal(view3dNext(true, VIEW3D_ALT_M * 1.05), true);
  assert.equal(view3dNext(false, VIEW3D_ALT_M * 0.95), false);
  // 往返穿越带：状态只在外沿翻转一次
  let s = false;
  for (const h of [
    20000, 9500, 9144, 8800, 8200, 8800, 9144, 9500, 10050, 12000,
  ])
    s = view3dNext(s, h);
  assert.equal(s, false);
});

/* R4-3 阈值常量口径：30,000 ft ≈ 9144 m，便于改定义不改架构。 */
test('R4 threshold constant matches the 30000 ft reading', () => {
  assert.equal(VIEW3D_ALT_M, 9144);
  assert.equal(VIEW3D_HYSTERESIS, 0.1);
});

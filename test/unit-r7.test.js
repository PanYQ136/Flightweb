/**
 * R7 单测：统一图标像素常量与调试覆盖边界（node 无 location → 默认 22）。
 * P1-1 追加：高度 LOD 分档（R7 的"全高度固定 22px"已被推翻）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLEET_ICON_PX,
  FLEET_LOD_FAR_PX,
  FLEET_LOD_MID_PX,
  fleetIconPx,
  fleetIconPxForHeight,
} from '../src/render/aircraftIcons.js';

test('R7 固定图标像素常量为 22', () => {
  assert.equal(FLEET_ICON_PX, 22);
});

test('R7 无 location（node/单测）回落默认 22', () => {
  assert.equal(fleetIconPx(), 22);
});

test('R7 ?iconPx 覆盖 clamp 到 12..40', () => {
  assert.equal(fleetIconPx('?iconPx=30'), 30);
  assert.equal(fleetIconPx('?iconPx=99'), 40);
  assert.equal(fleetIconPx('?iconPx=3'), 12);
  assert.equal(fleetIconPx('?iconPx=abc'), 22);
  assert.equal(fleetIconPx(''), 22);
});

test('R7 ?iconPx 在模块加载时解析一次，运行期不再重解析', async () => {
  const orig = globalThis.location;
  try {
    globalThis.location = { search: '?iconPx=30' };
    // 带 query 的动态 import 会重新求值模块 —— 等价于"重新加载一次页面"。
    const mod = await import(
      `../src/render/aircraftIcons.js?iconpx=${Date.now()}`
    );
    assert.equal(mod.fleetIconPx(), 30);
    // 运行期再改 location 不再影响结果：每帧每架飞机不再解析 URL。
    globalThis.location = { search: '?iconPx=12' };
    assert.equal(mod.fleetIconPx(), 30);
  } finally {
    if (orig === undefined) delete globalThis.location;
    else globalThis.location = orig;
  }
});

test('P1-1 高度 LOD：近档 22 → 中档 12 → 远档 6，边界含等号', () => {
  assert.equal(fleetIconPxForHeight(0), 22);
  assert.equal(fleetIconPxForHeight(799_999), 22);
  assert.equal(fleetIconPxForHeight(800_000), FLEET_LOD_MID_PX);
  assert.equal(fleetIconPxForHeight(2_999_999), FLEET_LOD_MID_PX);
  assert.equal(fleetIconPxForHeight(3_000_000), FLEET_LOD_FAR_PX);
  assert.equal(fleetIconPxForHeight(12_000_000), FLEET_LOD_FAR_PX);
});

test('P1-1 非法高度回落近档，且近档仍尊重 ?iconPx', () => {
  assert.equal(fleetIconPxForHeight(undefined), 22);
  assert.equal(fleetIconPxForHeight(NaN), 22);
  assert.equal(fleetIconPxForHeight(-1), 22);
  assert.equal(fleetIconPxForHeight(100_000, '?iconPx=30'), 30);
  assert.equal(fleetIconPxForHeight(900_000, '?iconPx=30'), 12);
});

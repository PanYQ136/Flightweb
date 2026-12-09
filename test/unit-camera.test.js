import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  TRACKED_FOLLOW_RANGE_M,
  TRACKED_MIN_RANGE_M,
  TRACKED_WHEEL_NOTCH_PX,
  TRACKED_WHEEL_STEP_RATIO,
  TRACKED_CLOSEUP_MAX_PX,
  TRACKED_CLOSEUP_NEAR_VIEWPORT_FRACTION,
  TRACKED_CLOSEUP_RAMP_START_M,
  clampTrackedCameraPosition,
  normalizeWheelDeltaPixels,
  trackedCloseupViewportFraction,
  trackedModelDisplayScale,
  trackedModelMaxPixelSize,
  trackedSelectionViewFrom,
  trackedWheelOffsetForRange,
  trackedWheelRangeAfterDelta,
} from '../src/view/trackedCamera.js';

const magnitude = (v) => Math.hypot(v.x, v.y, v.z);

test('跟随默认距离保持 280m，偏移仍在后上方', () => {
  assert.equal(TRACKED_FOLLOW_RANGE_M, 280);
  const offset = trackedSelectionViewFrom();
  assert.ok(Math.abs(magnitude(offset) - 280) < 1e-9);
  assert.ok(offset.x === 0);
  assert.ok(offset.y < 0);
  assert.ok(offset.z > 0);
});

test('特写跟随距离 1m，偏移等比缩放', () => {
  assert.equal(TRACKED_MIN_RANGE_M, 1);
  const offset = trackedSelectionViewFrom(TRACKED_MIN_RANGE_M);
  assert.ok(Math.abs(magnitude(offset) - 1) < 1e-9);
  assert.ok(Math.abs(offset.y + 0.8) < 1e-9);
  assert.ok(Math.abs(offset.z - 0.6) < 1e-9);
});

test('焦点 UI 像素预算按视口短边放大，近景从 558px 增长到 810px', () => {
  assert.equal(
    trackedModelMaxPixelSize({ viewportWidthPx: 1440, viewportHeightPx: 900 }),
    558,
  );
  assert.ok(
    Math.abs(
      trackedModelMaxPixelSize({
        viewportWidthPx: 390,
        viewportHeightPx: 844,
      }) - 241.8,
    ) < 1e-9,
  );
  assert.ok(
    Math.abs(
      trackedModelMaxPixelSize({
        viewportWidthPx: 844,
        viewportHeightPx: 390,
      }) - 241.8,
    ) < 1e-9,
  );
  assert.equal(
    trackedModelMaxPixelSize({
      viewportWidthPx: 1440,
      viewportHeightPx: 900,
      rangeM: TRACKED_MIN_RANGE_M,
    }),
    810,
  );
  assert.equal(
    trackedModelMaxPixelSize({
      viewportWidthPx: 1440,
      viewportHeightPx: 900,
      rangeM: TRACKED_CLOSEUP_RAMP_START_M,
    }),
    558,
  );
  assert.equal(
    trackedModelMaxPixelSize({ viewportWidthPx: 3840, viewportHeightPx: 2160 }),
    TRACKED_CLOSEUP_MAX_PX,
  );
  assert.equal(trackedModelMaxPixelSize({}), 200);
});

test('焦点 UI 像素预算从 60m 到 1m 单调增长，不随帧数变化', () => {
  const caps = [60, 40, 20, 10, 1].map((rangeM) =>
    trackedModelMaxPixelSize({
      viewportWidthPx: 1440,
      viewportHeightPx: 900,
      rangeM,
    }),
  );
  assert.equal(caps[0], 558);
  assert.equal(caps[4], 810);
  for (let i = 1; i < caps.length; i++) assert.ok(caps[i] > caps[i - 1]);
  assert.equal(trackedCloseupViewportFraction(60), 0.62);
  assert.equal(
    trackedCloseupViewportFraction(TRACKED_MIN_RANGE_M),
    TRACKED_CLOSEUP_NEAR_VIEWPORT_FRACTION,
  );
  assert.equal(trackedCloseupViewportFraction(280), 0.62);
});

test('1m 特写保持真实尺寸，允许相机进入机体', () => {
  const viewportWidthPx = 1440;
  const viewportHeightPx = 900;
  const fovyRad = 0.6926049486499279;
  const cap = trackedModelMaxPixelSize({
    viewportWidthPx,
    viewportHeightPx,
    rangeM: TRACKED_MIN_RANGE_M,
  });
  const scale = trackedModelDisplayScale(1);
  assert.equal(scale, 1);
  const focalLengthPx = viewportHeightPx / (2 * Math.tan(fovyRad / 2));
  const projectedDiameterPx =
    (2 * 34.41 * scale * focalLengthPx) / TRACKED_MIN_RANGE_M;
  assert.ok(projectedDiameterPx > cap);
  const renderedRadiusM = 34.41 * scale;
  assert.ok(renderedRadiusM > TRACKED_MIN_RANGE_M);
});

test('全缩放区间保持资产标定比例，不做近景缩模', () => {
  const fovyRad = 0.6926049486499279;
  const viewportHeightPx = 900;
  const focalLengthPx = viewportHeightPx / (2 * Math.tan(fovyRad / 2));
  for (const rangeM of [1, 2, 5, 10, 20, 40, 80, 140, 280, 500]) {
    const scale = trackedModelDisplayScale(0.98);
    assert.equal(scale, 0.98, `scale ${rangeM}`);
    const projectedDiameterPx = (2 * 34.41 * scale * focalLengthPx) / rangeM;
    assert.ok(
      Math.abs(
        projectedDiameterPx - (2 * 34.41 * 0.98 * focalLengthPx) / rangeM,
      ) < 1e-9,
      `projection ${rangeM}`,
    );
  }
  assert.equal(trackedModelDisplayScale(0), 1);
  assert.equal(trackedModelDisplayScale(Number.NaN), 1);
});

test('相机距离小于 1m 时沿视轴推回到最小距离', () => {
  const camera = {
    position: new Cesium.Cartesian3(0, 0, 0.5),
    direction: new Cesium.Cartesian3(0, 0, -1),
  };
  const previous = new Cesium.Cartesian3(0, 0, 0.5);
  assert.equal(clampTrackedCameraPosition(camera, previous), true);
  assert.ok(Math.abs(Cesium.Cartesian3.magnitude(camera.position) - 1) < 1e-9);
  assert.ok(Math.abs(camera.position.z - 1) < 1e-9);
});

test('滚轮增量按像素归一化，行/页模式不会变慢', () => {
  assert.equal(normalizeWheelDeltaPixels(1, 1, 844), 16);
  assert.equal(normalizeWheelDeltaPixels(1, 2, 844), 844);
  assert.equal(normalizeWheelDeltaPixels(120, 0, 844), 120);
});

test('每个滚轮档位产生固定的比例缩放，近远一致', () => {
  const far = trackedWheelRangeAfterDelta(280, -TRACKED_WHEEL_NOTCH_PX);
  const near = trackedWheelRangeAfterDelta(2, -TRACKED_WHEEL_NOTCH_PX);
  assert.ok(Math.abs(far / 280 - 1 / TRACKED_WHEEL_STEP_RATIO) < 1e-12);
  assert.ok(Math.abs(near / 2 - 1 / TRACKED_WHEEL_STEP_RATIO) < 1e-12);
});

test('同一总滚轮增量分段输入与一次输入结果一致', () => {
  const one = trackedWheelRangeAfterDelta(280, -TRACKED_WHEEL_NOTCH_PX);
  const first = trackedWheelRangeAfterDelta(280, -TRACKED_WHEEL_NOTCH_PX / 2);
  const second = trackedWheelRangeAfterDelta(
    first,
    -TRACKED_WHEEL_NOTCH_PX / 2,
  );
  assert.ok(Math.abs(one - second) < 1e-12);
});

test('1m 以下滚轮增量被夹到 1m，向外滚动保持比例', () => {
  assert.equal(trackedWheelRangeAfterDelta(1.18, -TRACKED_WHEEL_NOTCH_PX), 1);
  assert.equal(trackedWheelRangeAfterDelta(1, TRACKED_WHEEL_NOTCH_PX), 1.18);
});

test('滚轮直接缩放到精确目标距离，方向不变', () => {
  const offset = new Cesium.Cartesian3(0, -224, 168);
  const target = trackedWheelRangeAfterDelta(
    Cesium.Cartesian3.magnitude(offset),
    -TRACKED_WHEEL_NOTCH_PX,
  );
  const scaled = trackedWheelOffsetForRange(offset, target);
  assert.ok(scaled);
  assert.ok(Math.abs(Cesium.Cartesian3.magnitude(scaled) - target) < 1e-9);
  assert.ok(Math.abs(target / 280 - 1 / TRACKED_WHEEL_STEP_RATIO) < 1e-12);
  assert.ok(Math.abs(scaled.y / scaled.z + 224 / 168) < 1e-12);
});

test('近景滚轮每一步仍是同一个比例，不被绝对米数吞掉', () => {
  const offsets = [1.18, 1.01, 1.0001];
  for (const range of offsets) {
    const target = trackedWheelRangeAfterDelta(range, -TRACKED_WHEEL_NOTCH_PX);
    const scaled = trackedWheelOffsetForRange(
      new Cesium.Cartesian3(0, -0.8 * range, 0.6 * range),
      target,
    );
    assert.ok(scaled);
    assert.ok(Math.abs(Cesium.Cartesian3.magnitude(scaled) - target) < 1e-12);
    assert.equal(target, 1);
  }
});

test('滚轮连续 40 档与一次总增量得到同一距离', () => {
  let range = 280;
  for (let i = 0; i < 40; i++)
    range = trackedWheelRangeAfterDelta(range, -TRACKED_WHEEL_NOTCH_PX);
  const once = trackedWheelRangeAfterDelta(
    TRACKED_FOLLOW_RANGE_M,
    -40 * TRACKED_WHEEL_NOTCH_PX,
  );
  assert.ok(Math.abs(range - once) < 1e-9);
  assert.equal(range, 1);
});

test('相机距离大于 1m 时不做修正', () => {
  const camera = {
    position: new Cesium.Cartesian3(0, 0, 2),
    direction: new Cesium.Cartesian3(0, 0, -1),
  };
  const previous = new Cesium.Cartesian3(0, 0, 2);
  assert.equal(clampTrackedCameraPosition(camera, previous), false);
  assert.ok(Math.abs(Cesium.Cartesian3.magnitude(camera.position) - 2) < 1e-9);
});

test('相机穿过目标原点时回到上一侧并保持 1m', () => {
  const camera = {
    position: new Cesium.Cartesian3(0, 0, -0.5),
    direction: new Cesium.Cartesian3(0, 0, 1),
  };
  const previous = new Cesium.Cartesian3(0, 0, 0.5);
  assert.equal(clampTrackedCameraPosition(camera, previous), true);
  assert.ok(Math.abs(Cesium.Cartesian3.magnitude(camera.position) - 1) < 1e-9);
  assert.ok(Math.abs(camera.position.z - 1) < 1e-9);
});

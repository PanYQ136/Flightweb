/**
 * R-2：EGM96 1° 网格精度与懒加载契约。
 *
 * 1° 降采样只用于 MSL↔WGS84 显示换算；相对 15′ 原表的最大误差必须在
 * 1.5 m 内（实测样本 < 1 m）。同时锁住“未 ready 调用要报错”的契约。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { meanSeaLevel } from 'egm96-universal';
import {
  ensureGeoidReady,
  geoidHeight,
  orthometricToEllipsoidal,
  ellipsoidalToMslDisplayM,
} from '../src/geo/geoid.js';

const SAMPLES = [
  [40.08, 116.59],
  [31.14, 121.8],
  [0, 0],
  [-33.9, 151.2],
  [51.5, -0.1],
  [64.1, -21.9],
  [-90, 0],
  [90, 0],
  [37.6, -122.4],
];

test('R-2 EGM96 1° 网格与 15′ 原表误差 < 1.5 m', async () => {
  assert.throws(() => geoidHeight(0, 0), /before ensureGeoidReady/);
  await ensureGeoidReady();
  for (const [lat, lon] of SAMPLES) {
    const actual = geoidHeight(lat, lon);
    const expected = meanSeaLevel(lat, lon);
    assert.ok(Number.isFinite(actual), `${lat},${lon} should be finite`);
    assert.ok(
      Math.abs(actual - expected) < 1.5,
      `${lat},${lon}: ${actual} vs ${expected}`,
    );
  }
});

test('R-2 高程换算保持 h = H + N 且显示逆变换可还原', async () => {
  await ensureGeoidReady();
  const lat = 37.6;
  const lon = -122.4;
  const n = geoidHeight(lat, lon);
  const ellipsoid = orthometricToEllipsoidal(17, lat, lon);
  assert.ok(Math.abs(ellipsoid - (17 + n)) < 1e-9);
  const display = ellipsoidalToMslDisplayM(ellipsoid, n);
  assert.ok(Math.abs(display - 17) < 1e-9);
  assert.equal(ellipsoidalToMslDisplayM(123.4, NaN), 123.4);
});

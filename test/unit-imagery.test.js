/**
 * 境外底图回退单测（2026-11-20 建立，2026-11-21 包络多边形修订）：
 * 境内/境外切换判定 + 瓦片级别估算。只测纯函数，不实例化 Cesium（node --test 无 WebGL）。
 * 口径来源：高德境外 z≥8 占位瓦片实测（_logs/tile-fra-z12.png 等）；
 * 旧粗矩形 73–136E/17–54N 把首尔/乌兰巴托误判境内，改中国陆域多边形（含港澳台、海南）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldUseEsriForCenter,
  estimateTileLevel,
} from '../src/maps/imagery.js';

test('imagery: 境内主要城市任意级别都用高德', () => {
  const cities = [
    [118.1, 24.5], // 厦门（初始视角）
    [116.4, 39.9], // 北京
    [121.5, 31.2], // 上海
    [87.6, 43.8], // 乌鲁木齐
    [91.1, 29.65], // 拉萨
    [102.7, 25.0], // 昆明
    [126.6, 45.75], // 哈尔滨
  ];
  for (const [lon, lat] of cities) {
    assert.equal(shouldUseEsriForCenter(lon, lat, 3), false);
    assert.equal(shouldUseEsriForCenter(lon, lat, 12), false);
    assert.equal(shouldUseEsriForCenter(lon, lat, 18), false);
  }
});

test('imagery: 港澳台与海南按主权口径纳入高德覆盖', () => {
  assert.equal(shouldUseEsriForCenter(114.2, 22.3, 14), false); // 港澳
  assert.equal(shouldUseEsriForCenter(113.55, 22.15, 14), false); // 澳门
  assert.equal(shouldUseEsriForCenter(121.5, 25.03, 14), false); // 台北
  assert.equal(shouldUseEsriForCenter(120.3, 22.6, 14), false); // 高雄
  assert.equal(shouldUseEsriForCenter(121.0, 23.7, 14), false); // 台东
  assert.equal(shouldUseEsriForCenter(109.5, 18.25, 14), false); // 三亚
  assert.equal(shouldUseEsriForCenter(110.3, 20.0, 14), false); // 海口
});

test('imagery: 陆域边界城市不误遮（宁可境外边境带放宽）', () => {
  const border = [
    [122.4, 53.48], // 漠河（最北）
    [134.3, 48.36], // 抚远（最东）
    [75.99, 39.47], // 喀什（最西）
    [101.55, 21.45], // 勐腊（最南）
    [97.85, 24.0], // 瑞丽
    [107.97, 21.54], // 东兴
    [130.3, 42.86], // 珲春
    [124.35, 40.0], // 丹东
    [121.6, 38.9], // 大连
    [122.1, 37.5], // 威海
    [120.4, 36.1], // 青岛
    [79.0, 35.0], // 阿克赛钦
    [94.9, 29.2], // 米林
  ];
  for (const [lon, lat] of border) {
    assert.equal(shouldUseEsriForCenter(lon, lat, 12), false, `${lon},${lat}`);
  }
});

test('imagery: 境外 z≤7 保留高德低清真影像', () => {
  assert.equal(shouldUseEsriForCenter(8.55, 50.04, 5), false); // 法兰克福
  assert.equal(shouldUseEsriForCenter(8.55, 50.04, 7), false);
  assert.equal(shouldUseEsriForCenter(-74.0, 40.7, 0), false); // 纽约
  assert.equal(shouldUseEsriForCenter(126.98, 37.57, 7), false); // 首尔低清
});

test('imagery: 境外 z≥8 切 Esri（含旧矩形误判区）', () => {
  const foreign = [
    [8.55, 50.04, 8], // 法兰克福
    [139.7, 35.7, 12], // 东京
    [-0.12, 51.5, 15], // 伦敦
    [-74.0, 40.7, 10], // 纽约
    [126.98, 37.57, 12], // 首尔（旧矩形误判境内）
    [106.9, 47.9, 12], // 乌兰巴托（旧矩形误判境内）
    [125.75, 39.02, 12], // 平壤
    [131.9, 43.1, 12], // 海参崴
    [76.9, 43.25, 12], // 阿拉木图
    [77.2, 28.6, 12], // 德里
    [105.85, 21.03, 12], // 河内
    [85.3, 27.7, 12], // 加德满都
    [100.5, 13.75, 12], // 曼谷
    [103.8, 1.35, 12], // 新加坡
  ];
  for (const [lon, lat, z] of foreign) {
    assert.equal(shouldUseEsriForCenter(lon, lat, z), true, `${lon},${lat}`);
  }
});

test('imagery: 非法坐标保守回落高德（不影响启动路径）', () => {
  assert.equal(shouldUseEsriForCenter(NaN, 30, 12), false);
  assert.equal(shouldUseEsriForCenter(118, NaN, 12), false);
  assert.equal(shouldUseEsriForCenter(Infinity, 30, 12), false);
});

test('imagery: 高度→级别估算与实测占位边界对齐', () => {
  assert.equal(estimateTileLevel(8000), 14); // low 档：境外必走 Esri
  assert.equal(estimateTileLevel(9144), 14); // band 档
  assert.equal(estimateTileLevel(250000), 9); // topdown 档：z9 ≥ 8 走 Esri
  assert.equal(estimateTileLevel(12000000), 3); // 初始全球视角：z3 用高德低清
});

test('imagery: 级别估算钳位与非法输入安全', () => {
  assert.equal(estimateTileLevel(0), 18);
  assert.equal(estimateTileLevel(1e12), 0);
  assert.equal(estimateTileLevel(8000, 0), 4); // 视口 0 回落 1px 不除零
});

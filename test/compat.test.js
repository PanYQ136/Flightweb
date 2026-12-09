import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  wgsToGcj,
  gcjToWgs,
  scoreGpuTier,
  detectGpuProfile,
  locateDevice,
} from '../src/compat/legacyCapabilities.js';

test('gcj-02: 境外坐标原样返回', () => {
  assert.deepEqual(wgsToGcj(35.68, 139.69), [35.68, 139.69]);
  assert.deepEqual(gcjToWgs(35.68, 139.69), [35.68, 139.69]);
});

test('gcj-02: 境内有偏移且反解自洽（误差 < 1e-5 度）', () => {
  const [gLat, gLon] = wgsToGcj(39.9042, 116.4074); // 北京
  assert.ok(Math.abs(gLat - 39.9042) > 0.001, '纬度应发生偏移');
  assert.ok(Math.abs(gLon - 116.4074) > 0.001, '经度应发生偏移');
  const [wLat, wLon] = gcjToWgs(gLat, gLon);
  assert.ok(Math.abs(wLat - 39.9042) < 1e-5, `反解纬度误差过大: ${wLat}`);
  assert.ok(Math.abs(wLon - 116.4074) < 1e-5, `反解经度误差过大: ${wLon}`);
});

test('gpu tier: 软件渲染为 low、独显为 high、未知为 medium', () => {
  assert.equal(scoreGpuTier('Google SwiftShader'), 'low');
  assert.equal(scoreGpuTier('ANGLE (Intel UHD Graphics 620)'), 'medium');
  assert.equal(scoreGpuTier('NVIDIA GeForce RTX 3060'), 'high');
  assert.equal(scoreGpuTier(''), 'medium');
});

test('gpu profile: 无 WebGL 时降级 low，不抛异常', () => {
  const fake = {
    document: {
      createElement: () => ({ getContext: () => null }),
    },
    navigator: { hardwareConcurrency: 2, deviceMemory: 2 },
    matchMedia: () => ({ matches: false }),
  };
  const profile = detectGpuProfile(fake);
  assert.equal(profile.tier, 'low');
  // 现行口径：无 WebGL 的名称是稳定英文标识 no-webgl（界面层再做翻译）；
  // 本文件此前未列入 test:unit，旧断言 '无 WebGL' 停留在 i18n 之前的版本。
  assert.equal(profile.name, 'no-webgl');
});

test('locate: 无 geolocation 时明确拒绝', async () => {
  await assert.rejects(
    () => locateDevice({}, { navigator: {} }),
    /geolocation-unavailable/,
  );
});

/**
 * 服务端 SI 换算工具：缺失/非有限输入返回 null；已知单位换算与符号保持正确。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  feetToMeters,
  fpmToMetersPerSecond,
  kilometersPerHourToMetersPerSecond,
  knotsToMetersPerSecond,
} from '../server/providers/common/units.js';

test('无效输入一律返回 null，不编造数值', () => {
  for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(feetToMeters(value), null);
    assert.equal(fpmToMetersPerSecond(value), null);
    assert.equal(knotsToMetersPerSecond(value), null);
    assert.equal(kilometersPerHourToMetersPerSecond(value), null);
  }
});

test('英尺、fpm、节、km/h 换算为 SI 单位并保留符号', () => {
  assert.equal(feetToMeters(1000), 304.8);

  assert.equal(fpmToMetersPerSecond(600), 3.048);
  assert.equal(fpmToMetersPerSecond(-600), -3.048);

  assert.ok(Math.abs(knotsToMetersPerSecond(100) - 51.4444444444) < 1e-9);
  assert.equal(kilometersPerHourToMetersPerSecond(36), 10);
});

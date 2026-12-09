import test from 'node:test';
import assert from 'node:assert/strict';
import { safeObliquePitch } from '../src/ui/viewPitch.js';
import { createMilitaryRegistry } from '../src/layers/aircraft/classification.js';

const deg = (rad) => (rad * 180) / Math.PI;

test('斜视俯仰角：低空保持标准 −45°（相对水平面）', () => {
  assert.equal(deg(safeObliquePitch(0)), -45);
  assert.equal(deg(safeObliquePitch(20000)), -45);
  assert.equal(deg(safeObliquePitch(200000)), -45);
});

test('斜视俯仰角：高空离天底不超过地平线弧的 60%，视线中心仍在地球上', () => {
  const R = 6378137;
  for (const h of [225000, 1000000, 6371000, 12000000, 36000000]) {
    const pitchDeg = deg(safeObliquePitch(h));
    const horizonDeg = deg(Math.asin(R / (R + h)));
    // Cesium 的 pitch 从水平面量：离天底角距 = 90° − |pitch|
    const fromNadir = 90 - Math.abs(pitchDeg);
    assert.ok(fromNadir <= 45.000001, `h=${h} 离天底不得超过 45°`);
    assert.ok(fromNadir < horizonDeg, `h=${h} 视线必须先落到地面`);
    assert.ok(Math.abs(fromNadir - Math.min(45, horizonDeg * 0.6)) < 1e-6);
    assert.ok(pitchDeg <= -45, `h=${h} 俯角不得比 −45° 更平`);
  }
  // 初始机位 12,000 km：约 −77.8°（旧实现固定 −45°，整屏星空）。
  const initial = deg(safeObliquePitch(12000000));
  assert.ok(initial < -77 && initial > -79, `实际 ${initial}`);
});

test('斜视俯仰角：越高越接近天底（离天底角距单调不增）；非法输入按地面处理', () => {
  const hs = [0, 200000, 1000000, 12000000];
  const fromNadir = hs.map((h) => 90 - Math.abs(deg(safeObliquePitch(h))));
  assert.deepEqual(
    fromNadir,
    [...fromNadir].sort((a, b) => b - a),
  );
  assert.equal(deg(safeObliquePitch(NaN)), -45);
  assert.equal(deg(safeObliquePitch(undefined)), -45);
  assert.equal(deg(safeObliquePitch(-5)), -45);
});

function registryHarness() {
  let nowMs = 1_000_000;
  const calls = [];
  let fail = true;
  const source = {
    async getSnapshot() {
      return { records: [] };
    },
    async getIdentities() {
      calls.push(nowMs);
      if (fail) throw new Error('502');
      return ['ae01aa'];
    },
  };
  const registry = createMilitaryRegistry({ source, now: () => nowMs });
  const tick = (ms) => {
    nowMs += ms;
    return registry.refreshMilitaryRegistryIfStale();
  };
  return { registry, calls, tick, heal: () => (fail = false) };
}

test('军航身份刷新：失败后 5 min 才重试，不再每分钟打一次必败请求', async () => {
  const h = registryHarness();
  await h.tick(0); // 首次刷新 → 失败
  assert.equal(h.calls.length, 1);
  await h.tick(61_000); // 旧的 60 s 节奏会再打一次
  await h.tick(120_000);
  assert.equal(h.calls.length, 1, '失败后的 5 min 内不应再请求上游');
  await h.tick(150_000); // 累计 331 s > 5 min
  assert.equal(h.calls.length, 2);
  assert.equal(h.registry.isMilitaryIcao('AE01AA'), false);
});

test('军航身份刷新：上游恢复后回到 60 s 节奏并登记身份', async () => {
  const h = registryHarness();
  await h.tick(0);
  h.heal();
  await h.tick(5 * 60_000 + 1000);
  assert.equal(h.calls.length, 2);
  assert.equal(h.registry.isMilitaryIcao('AE01AA'), true);
  // 成功后重新按 60 s 刷新
  await h.tick(61_000);
  assert.equal(h.calls.length, 3);
});

/**
 * 跟随乱跳整改的单测：#1 区域覆盖语义 + #4 pump 单飞合并。
 *
 * #3（自动降档接管 MSAA/分辨率）在 test:unit 里需要完整 Cesium viewer，
 * 用实机探针取证（见 probe-follow-tier.mjs），此处不造假 stub。
 *
 * 运行：
 *   node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-follow-hardening.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRegionalCoverage,
  REGIONAL_COVERAGE_PREFIX,
  REGIONAL_RETAIN_MAX_MS,
} from '../src/layers/flights/recordPolicy.js';
import { FlightRecords } from '../src/layers/flights/records.js';
import { createAppPolling } from '../src/app/createFlightsApp/polling.js';

/* ─────────────────────────  #1  coverage 语义  ───────────────────────── */

test('#1 只有 OpenSky 视口 bbox 前缀算区域态，其它源字符串一律不算', () => {
  assert.equal(isRegionalCoverage('OpenSky view bbox 12.5deg'), true);
  assert.equal(isRegionalCoverage(REGIONAL_COVERAGE_PREFIX), true);
  // 全球 / 其它 feed / 缺失值：保持原有严格语义。
  for (const s of [
    'worldwide upstream snapshot',
    'military upstream snapshot',
    'received AIS positions',
    'synthetic demo fleet — 480 routes',
    'OpenSky worldwide',
    '',
    null,
    undefined,
    42,
  ])
    assert.equal(isRegionalCoverage(s), false, `误判区域态: ${String(s)}`);
});

function recordsWith(id, observedReceiptMs, onGround = false) {
  const r = new FlightRecords({
    geoidHeight: () => 0,
    cachedGroundFloor: () => null,
    floorAltitudeM: () => 0,
  });
  r.data.set(id, { id, observedReceiptMs, onGround });
  return r;
}

test('#1 区域快照不得把盒外未落地目标判为消失', () => {
  const now = Date.now();
  const id = 'a1b2c3';
  const r = recordsWith(id, now - 60_000); // 1 分钟前观测到

  // 旧语义：complete=true 的快照里没它 → 逐轮累计缺席，第 MISSING_POLL_LIMIT(3)
  // 轮 remove。计数必须跨轮累积，所以这里不清空 missingPolls。
  const args = { complete: true, retainIds: new Set(), likelyLanded: false };
  assert.equal(r.absence(id, { ...args, regional: false }), 'stale');
  assert.equal(r.absence(id, { ...args, regional: false }), 'stale');
  assert.equal(
    r.absence(id, { ...args, regional: false }),
    'remove',
    '非区域态仍应按缺席轮数淘汰（原语义不变）',
  );

  // 新语义：区域态在保留窗内一律 retain，且不累计缺席轮数。
  const r2 = recordsWith(id, now - 60_000);
  for (let i = 0; i < 10; i++)
    assert.equal(r2.absence(id, { ...args, regional: true }), 'retain');
  assert.equal(r2.missingPolls.size, 0, '区域态保留不应污染 missingPolls 计数');
});

test('#1 区域保留有上限，防止持续平移时无界增长', () => {
  const id = 'd4e5f6';
  const stale = recordsWith(id, Date.now() - REGIONAL_RETAIN_MAX_MS - 1000);
  const verdict = stale.absence(id, {
    complete: true,
    retainIds: new Set(),
    likelyLanded: false,
    regional: true,
  });
  assert.notEqual(verdict, 'retain', '超出保留窗必须回落到缺席轮数淘汰路径');
});

test('#1 已落地目标不享受区域延长保留', () => {
  // 否则会退回"机场里停着幽灵飞机"的老问题（LANDED_MISSING_POLL_LIMIT=1）。
  const id = 'aa1122';
  const r = recordsWith(id, Date.now() - 1000, true);
  const v = r.absence(id, {
    complete: true,
    retainIds: new Set(),
    likelyLanded: true,
    regional: true,
  });
  assert.notEqual(v, 'retain');
});

/* ─────────────────  #1  区域保留的 STALE 视觉信号  ───────────────── */

test('#1 区域保留置 staleVisual，但绝不污染 missingPolls 计数', () => {
  const id = 'b0x0ut';
  const r = recordsWith(id, Date.now() - 60_000);
  const args = {
    complete: true,
    retainIds: new Set(),
    likelyLanded: false,
    regional: true,
  };
  for (let i = 0; i < 5; i++)
    assert.equal(r.absence(id, args), 'retain', '保留窗内应持续 retain');
  assert.equal(r.isStaleVisual(id), true, '盒外保留目标应标记为视觉陈旧');
  assert.equal(
    r.missingPolls.size,
    0,
    '既有契约：区域保留不得推进缺席淘汰计数',
  );
});

test('#1 收到新位置（重新入盒）即清除 staleVisual', () => {
  const id = 'c0meback';
  const r = recordsWith(id, Date.now() - 60_000);
  r.absence(id, {
    complete: true,
    retainIds: new Set(),
    likelyLanded: false,
    regional: true,
  });
  assert.equal(r.isStaleVisual(id), true);
  // 模拟下一轮快照里它重新出现 → receive()。
  r.receive(
    {
      id,
      callsign: 'TEST1',
      longitude: 118,
      latitude: 24,
      baroAltitudeM: 10000,
      onGround: false,
      speedMps: 250,
      courseDeg: 90,
    },
    {
      viewerLatDeg: null,
      viewerLonDeg: null,
      trackedId: null,
      floorWarmPoints: [],
    },
  );
  assert.equal(r.isStaleVisual(id), false, '重新入盒必须恢复新鲜外观');
});

test('#1 forget 清除 staleVisual，避免淘汰后残留', () => {
  const id = 'd3leted';
  const r = recordsWith(id, Date.now() - 60_000);
  r.absence(id, {
    complete: true,
    retainIds: new Set(),
    likelyLanded: false,
    regional: true,
  });
  assert.equal(r.isStaleVisual(id), true);
  r.forget(id);
  assert.equal(r.isStaleVisual(id), false);
});

test('#1 非区域态的 retain（部分接纳）不置 staleVisual，保持原语义', () => {
  // !complete 的 retain 与区域 retain 语义不同：部分接纳的目标可能仍在盒内只是
  // 某行解析失败，不该被误判为「盒外滑行」而变暗。
  const id = 'e8partial';
  const r = recordsWith(id, Date.now() - 60_000);
  const v = r.absence(id, {
    complete: false,
    retainIds: new Set([id]),
    likelyLanded: false,
    regional: false,
  });
  assert.equal(v, 'retain');
  assert.equal(r.isStaleVisual(id), false, '部分接纳保留不得触发陈旧视觉');
});

test('#1 超出保留窗后回落到缺席计数，staleVisual 不再新增', () => {
  const id = 'f9expired';
  const r = recordsWith(id, Date.now() - REGIONAL_RETAIN_MAX_MS - 1000);
  const args = {
    complete: true,
    retainIds: new Set(),
    likelyLanded: false,
    regional: true,
  };
  const verdict = r.absence(id, args);
  assert.notEqual(verdict, 'retain', '超窗应回落淘汰路径');
  assert.equal(verdict, 'stale');
  assert.equal(
    r.isStaleVisual(id),
    false,
    '超窗走的是 missingPolls 计数，不再经 staleVisual',
  );
  assert.equal(r.missingPolls.get(id), 1);
});

/* ─────────────────────────  #4  pump 单飞  ───────────────────────── */

function harness() {
  let updateCalls = 0;
  const resolvers = [];
  const controller = { signal: { aborted: false } };
  const ctx = {
    switching: false,
    initialized: true,
    mode: 'live',
    feed: 'opensky',
    controller,
    timer: null,
    failureStreak: 0,
    realtime: null,
    lastRealtimePumpMs: 0,
    resumePumpInFlight: false,
  };
  const flights = {
    init: async () => {},
    enable: () => {},
    update: () => {
      updateCalls++;
      return new Promise((resolve) => resolvers.push(resolve));
    },
    getStats: () => ({}),
  };
  const polling = createAppPolling({
    ctx,
    flights,
    viewer: {},
    statusBar: { showBanner: () => {}, hideBanner: () => {} },
    refreshMs: 30_000,
    pageLifecycle: { disposed: false, add: () => {} },
    readout: {
      setReadoutError: () => {},
      renderReadout: () => {},
      liveFailureReason: () => null,
      fallbackText: (x) => x,
    },
  });
  // 释放「当前已发起的全部」在途请求；串行场景下每次只会有一个。
  const done = () => {
    const batch = resolvers.splice(0, resolvers.length);
    for (const r of batch) r();
  };
  return { polling, ctx, updateCalls: () => updateCalls, done };
}

test('#4 同一 signal 的并发 pump 合并为一趟上游请求', async () => {
  const h = harness();
  const first = h.polling.pump(h.ctx.controller.signal);
  const second = h.polling.pump(h.ctx.controller.signal);
  assert.equal(h.updateCalls(), 1, '并发第二趟不得再打上游');
  assert.equal(first, second, '并发调用应共享同一个 in-flight promise');
  h.done();
  assert.equal(await first, true);
});

test('#4 一趟结束后可以重新发起', async () => {
  const h = harness();
  const a = h.polling.pump(h.ctx.controller.signal);
  h.done();
  await a;
  const b = h.polling.pump(h.ctx.controller.signal);
  h.done();
  await b;
  assert.equal(h.updateCalls(), 2, '串行 pump 必须各打一次');
});

test('#4 不同 signal 不合并（pageshow 换 controller 的语义保持）', async () => {
  const h = harness();
  const a = h.polling.pump(h.ctx.controller.signal);
  const fresh = { signal: { aborted: false } };
  const b = h.polling.pump(fresh.signal);
  assert.notEqual(a, b, '不同 signal 不能共享同一趟');
  assert.equal(h.updateCalls(), 2);
  h.done();
  await a;
  await b;
});

test('#4 switching 期间直接短路，不触上游', async () => {
  const h = harness();
  h.ctx.switching = true;
  assert.equal(await h.polling.pump(h.ctx.controller.signal), false);
  assert.equal(h.updateCalls(), 0);
});

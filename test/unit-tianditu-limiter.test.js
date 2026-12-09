/**
 * 天地图代理的并发闸门与 429 冷却（createUpstreamLimiter）单测。
 *
 * 这批逻辑靠读代码不可靠：本次第一版信号量就把槽位交接写错了（局部变量
 * 遮蔽 + 队列与计数脱节）。所以直接驱动工厂本身，用注入时钟，不碰网络。
 *
 * 运行：
 *   node --test-concurrency=1 --test test/unit-tianditu-limiter.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpstreamLimiter } from '../server/providers/imagery/tianditu.js';

const clock = () => {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
};

const headersOf = (map) => ({
  get: (k) =>
    Object.hasOwn(map, k.toLowerCase()) ? map[k.toLowerCase()] : null,
});

test('闸门：前 max 个立即放行，第 max+1 个必须等待', async () => {
  const limiter = createUpstreamLimiter({ max: 6 });
  const releases = [];
  for (let i = 0; i < 6; i++) releases.push(await limiter.acquire());
  assert.equal(limiter.active, 6);
  assert.equal(limiter.queued, 0);

  let seventhGranted = false;
  const seventh = limiter.acquire().then((release) => {
    seventhGranted = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(seventhGranted, false, '满员时不得放行');
  assert.equal(limiter.queued, 1);

  releases[0]();
  await seventh;
  assert.equal(seventhGranted, true, '释放一个槽位后必须放行等待者');
  assert.equal(limiter.active, 6, '交接后在途数应回到上限');
  assert.equal(limiter.queued, 0);
});

test('闸门：释放函数幂等，重复调用不会把计数打成负数或超发', async () => {
  const limiter = createUpstreamLimiter({ max: 2 });
  const a = await limiter.acquire();
  const b = await limiter.acquire();
  assert.equal(limiter.active, 2);

  a();
  a();
  a();
  assert.equal(limiter.active, 1, '三次释放只应生效一次');

  b();
  b();
  assert.equal(limiter.active, 0);

  // 超发检查：释放后仍可正常拿到两个槽位，第三个必须排队
  const c = await limiter.acquire();
  const d = await limiter.acquire();
  assert.equal(limiter.active, 2);
  let granted = false;
  limiter.acquire().then(() => {
    granted = true;
  });
  await Promise.resolve();
  assert.equal(granted, false);
  c();
  d();
});

test('闸门：等待者按 FIFO 放行', async () => {
  const limiter = createUpstreamLimiter({ max: 1 });
  const first = await limiter.acquire();
  const order = [];
  const w1 = limiter.acquire().then((r) => {
    order.push(1);
    return r;
  });
  const w2 = limiter.acquire().then((r) => {
    order.push(2);
    return r;
  });
  assert.equal(limiter.queued, 2);
  first();
  const r1 = await w1;
  assert.equal(order[0], 1);
  r1();
  const r2 = await w2;
  assert.deepEqual(order, [1, 2]);
  r2();
});

test('冷却：throttleFor 之后 remainingThrottleMs 递减，到期归零', () => {
  const c = clock();
  const limiter = createUpstreamLimiter({ max: 6, now: c.now });
  assert.equal(limiter.remainingThrottleMs(), 0);

  const sec = limiter.throttleFor(60_000);
  assert.equal(sec, 60);
  assert.equal(limiter.remainingThrottleMs(), 60_000);

  c.advance(20_000);
  assert.equal(limiter.remainingThrottleMs(), 40_000);

  c.advance(40_000);
  assert.equal(limiter.remainingThrottleMs(), 0, '冷却到期后必须放行');
});

test('冷却：只延长不缩短（后到的更长 Retry-After 不能被短的要回去）', () => {
  const c = clock();
  const limiter = createUpstreamLimiter({ max: 6, now: c.now });
  limiter.throttleFor(120_000);
  const afterShort = limiter.throttleFor(10_000);
  assert.equal(afterShort, 120, '短冷却不得覆盖已在进行的长冷却');
});

test('冷却：上限封顶，非法值退回缺省', () => {
  const c = clock();
  const limiter = createUpstreamLimiter({
    max: 6,
    defaultMs: 60_000,
    maxMs: 15_000,
    now: c.now,
  });
  assert.equal(limiter.throttleFor(9_999_999), 15, '必须封顶到 maxMs');
  assert.equal(limiter.throttleFor(-5), 15, '负值走缺省并被封顶');
});

test('Retry-After：秒数、HTTP-date、缺失、越界四种输入', () => {
  const c = clock();
  const limiter = createUpstreamLimiter({
    max: 6,
    defaultMs: 60_000,
    maxMs: 600_000,
    now: c.now,
  });

  assert.equal(
    limiter.retryAfterMsOf({ headers: headersOf({ 'retry-after': '30' }) }),
    30_000,
  );
  // HTTP-date 形式：相对当前注入时钟 +90s
  const date = new Date(c.now() + 90_000).toUTCString();
  assert.equal(
    limiter.retryAfterMsOf({ headers: headersOf({ 'retry-after': date }) }),
    90_000,
  );
  assert.equal(
    limiter.retryAfterMsOf({ headers: headersOf({}) }),
    60_000,
    '没有 Retry-After 时用缺省',
  );
  assert.equal(
    limiter.retryAfterMsOf({ headers: headersOf({ 'retry-after': '999999' }) }),
    600_000,
    '超过上限必须封顶',
  );
  assert.equal(
    limiter.retryAfterMsOf({}),
    60_000,
    '响应没有 headers 方法时不得抛错',
  );
});

test('Retry-After：过去的 HTTP-date 走缺省而不是 0/负数', () => {
  const c = clock();
  const limiter = createUpstreamLimiter({
    max: 6,
    defaultMs: 60_000,
    now: c.now,
  });
  const past = new Date(c.now() - 5_000).toUTCString();
  assert.equal(
    limiter.retryAfterMsOf({ headers: headersOf({ 'retry-after': past }) }),
    60_000,
  );
});

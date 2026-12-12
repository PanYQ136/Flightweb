/**
 * 响应缓存单测：正/负 TTL 过期、LRU 淘汰、inflight 单飞去重。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createResponseCache } from '../server/providers/common/response-cache.js';

test('正缓存命中返回数据；过期后清除', () => {
  let t = 1_000_000;
  const cache = createResponseCache({ maxEntries: 2, now: () => t });
  cache.put('p', { v: 1 }, { ttlMs: 60 });
  assert.deepEqual(cache.get('p'), { negative: false, data: { v: 1 } });

  t += 61;
  assert.equal(cache.get('p'), null);
});

test('负缓存 TTL 短于正缓存：先过期，正缓存仍在', () => {
  let t = 1_000_000;
  const cache = createResponseCache({ maxEntries: 2, now: () => t });
  cache.put('p', { v: 1 }, { ttlMs: 60 });
  cache.put('n', null, { negative: true, ttlMs: 30 });

  t += 31;
  assert.equal(cache.get('n'), null);
  assert.deepEqual(cache.get('p'), { negative: false, data: { v: 1 } });
});

test('LRU 淘汰最久未使用的条目', () => {
  let t = 1_000_000;
  const cache = createResponseCache({ maxEntries: 2, now: () => t });
  cache.put('a', 1, { ttlMs: 60 });
  t += 10;
  cache.put('b', 2, { ttlMs: 60 });
  t += 10;
  cache.get('a'); // 刷新 a 的最近使用位
  t += 10;
  cache.put('c', 3, { ttlMs: 60 });

  assert.equal(cache.size(), 2);
  assert.equal(cache.get('b'), null);
  assert.deepEqual(cache.get('a'), { negative: false, data: 1 });
  assert.deepEqual(cache.get('c'), { negative: false, data: 3 });
});

test('inflight 单飞：并发同键只触发一次上游，两个等待者共享结果', async () => {
  let calls = 0;
  const cache = createResponseCache({ maxEntries: 2, now: () => 1_000_000 });
  const producer = async () => {
    calls += 1;
    await new Promise((resolve) => setImmediate(resolve));
    return 42;
  };
  const start = () => {
    const existing = cache.inflightGet('k');
    if (existing) return existing;
    const promise = producer();
    cache.inflightSet('k', promise);
    promise.finally(() => cache.inflightDelete('k'));
    return promise;
  };

  const [a, b] = await Promise.all([start(), start()]);
  assert.equal(calls, 1);
  assert.equal(a, 42);
  assert.equal(b, 42);
});

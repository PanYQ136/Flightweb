/**
 * R13：socket.io 实时加速通道的纯函数/决策单测（不依赖真实网络连接）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectNotification,
  internalFlightFetcher,
} from '../server/realtime.js';
import {
  shouldUseRealtime,
  createRealtimeClient,
} from '../src/app/realtimeClient.js';

test('R13 通知投影：只广播精简真实字段，异常/非 200 一律 null', () => {
  const ok = projectNotification({
    status: 200,
    body: JSON.stringify({ time: 1700000000, states: [[], [], []] }),
    headers: { 'x-flight-source': 'opensky' },
  });
  assert.equal(ok.count, 3);
  assert.equal(ok.source, 'opensky');
  assert.equal(ok.observedAtMs, 1700000000 * 1000);
  assert.ok(Number.isFinite(ok.at));
  assert.equal(
    projectNotification({ status: 500, body: '{}', headers: {} }),
    null,
  );
  assert.equal(
    projectNotification({ status: 200, body: 'not-json', headers: {} }),
    null,
  );
  const noTime = projectNotification({
    status: 200,
    body: JSON.stringify({ states: [] }),
    headers: {},
  });
  assert.ok(Number.isFinite(noTime.observedAtMs), '缺 time 时用本地时间兜底');
  assert.equal(noTime.count, 0);
});

test('R13 内部取数：复用 middleware 栈，不新开网络请求', async () => {
  const seen = [];
  const stack = {
    handle(req, res) {
      seen.push(req.url);
      res.setHeader('X-Flight-Source', 'opensky');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ time: 1, states: [] }));
    },
  };
  const fetcher = internalFlightFetcher(stack);
  const r = await fetcher({ lat: 40.0773, lon: 116.5967, src: 'opensky' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-flight-source'], 'opensky');
  assert.ok(seen[0].startsWith('/api/flights?'), '应走内部 /api/flights');
  assert.match(seen[0], /lat=40\.0773/);
});

test('R13 内部取数：next(err) 与超时都会结算，不永久锁死 inFlight', async () => {
  const failing = {
    handle(req, res, next) {
      next(new Error('boom'));
    },
  };
  await assert.rejects(internalFlightFetcher(failing)({}), /boom/);

  const hanging = { handle() {} };
  await assert.rejects(
    internalFlightFetcher(hanging, { timeoutMs: 20 })({}),
    /timed out/,
  );
});

test('R13 启用决策：demo/verify/显式关闭均不启用，live 默认启用', () => {
  assert.equal(shouldUseRealtime({ search: '', mode: 'live' }), true);
  assert.equal(shouldUseRealtime({ search: '?demo=1', mode: 'demo' }), false);
  // ?demo=0/false 与 readInitialMode() 一致，仍是 live。
  assert.equal(shouldUseRealtime({ search: '?demo=0', mode: 'live' }), true);
  assert.equal(
    shouldUseRealtime({ search: '?demo=false', mode: 'live' }),
    true,
  );
  assert.equal(shouldUseRealtime({ search: '?verify=1', mode: 'live' }), false);
  assert.equal(
    shouldUseRealtime({ search: '?realtime=0', mode: 'live' }),
    false,
  );
  assert.equal(
    shouldUseRealtime({ search: '?norealtime=1', mode: 'live' }),
    false,
  );
});

test('R13 客户端：无 socket.io 实现时 noop 降级，回调异常不外泄', async () => {
  let noticed = 0;
  const client = createRealtimeClient({
    onSnapshot: () => {
      noticed += 1;
      throw new Error('callback boom');
    },
    ioFactory: () => {
      const handlers = {};
      return {
        connected: true,
        on(type, fn) {
          handlers[type] = fn;
        },
        emit() {},
        disconnect() {},
        __handlers: handlers,
      };
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.available, true);
  assert.doesNotThrow(() => client.close());

  const broken = createRealtimeClient({
    onSnapshot: () => {
      noticed += 1;
    },
    ioFactory: () => {
      throw new Error('socket.io unavailable');
    },
  });
  // 工厂抛错 → 静默降级为不可用，不抛异常、不回调。
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(broken.available, false);
  broken.close();
  assert.equal(noticed, 0);
});

/**
 * 飞常准 provider P0 骨架单测：
 *  - 配置解析（缺 URL/令牌即禁用，零网络请求）；
 *  - 熔断器状态机（阈值开路、冷却恢复、成功重置）；
 *  - 路由挂载、方法限制、入参白名单、降级响应不抛未捕获异常。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVariflightBreaker,
  isEmptyProjection,
  mappedFlightNumber,
  resolveVariflightConfig,
  trackLandedCacheTtlMs,
  variflightProxies,
  validateVariflightAirportBoard,
  validateVariflightCabin,
  validateVariflightOps,
  validateVariflightTrack,
} from '../server/providers/aircraft/variflight.js';

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    get statusCode() {
      return this.status;
    },
    set statusCode(value) {
      this.status = value;
    },
    writeHead(status, headers = {}) {
      this.status = status;
      for (const [k, v] of Object.entries(headers)) {
        this.headers[String(k).toLowerCase()] = String(v);
      }
    },
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value);
    },
    end(body) {
      this.body = body ?? null;
    },
  };
}

function loopbackReq(url, method = 'GET', headers = {}) {
  return {
    method,
    url,
    headers: { host: '127.0.0.1:4300', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
    resume() {},
  };
}

function captureRoutes(plugin) {
  const handlers = new Map();
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        handlers.set(path, fn);
      },
    },
  });
  return handlers;
}

test('配置解析：URL 与令牌同时存在才启用，缺一即禁用', () => {
  assert.deepEqual(resolveVariflightConfig({}), {
    enabled: false,
    baseUrl: '',
    token: '',
    backupUrl: '',
    backupKey: '',
    backupEnabled: false,
  });
  assert.equal(
    resolveVariflightConfig({ VARIFLIGHT_MCP_URL: 'https://x.test' }).enabled,
    false,
  );
  assert.equal(
    resolveVariflightConfig({ VARIFLIGHT_MCP_TOKEN: 'secret' }).enabled,
    false,
  );
  const on = resolveVariflightConfig({
    VARIFLIGHT_MCP_URL: 'https://x.test',
    VARIFLIGHT_MCP_TOKEN: 'secret',
  });
  assert.equal(on.enabled, true);
  assert.equal(on.baseUrl, 'https://x.test');
  assert.equal(on.token, 'secret');

  const backupOnly = resolveVariflightConfig({
    VARIFLIGHT_BACKUP_MCP_URL: 'https://backup.test',
    VARIFLIGHT_BACKUP_API_KEY: 'backup-key',
  });
  assert.equal(backupOnly.enabled, true);
  assert.equal(backupOnly.backupEnabled, true);
});

test('熔断器：连续失败达阈值开路，冷却后恢复，成功计数清零', () => {
  let t = 1_000_000;
  const breaker = createVariflightBreaker({
    now: () => t,
    threshold: 3,
    cooldownMs: 60_000,
  });
  assert.equal(breaker.allow(), true);
  breaker.recordFailure();
  breaker.recordFailure();
  assert.equal(breaker.allow(), true);
  breaker.recordFailure();
  assert.equal(breaker.allow(), false);

  t += 61_000;
  assert.equal(breaker.allow(), true);

  breaker.recordFailure();
  breaker.recordFailure();
  breaker.recordFailure();
  assert.equal(breaker.allow(), false);
  breaker.recordSuccess();
  assert.equal(breaker.allow(), true);
});

test('航迹落地且有落地时间才启用 24h 正缓存，飞行中保持 60s', () => {
  assert.equal(
    trackLandedCacheTtlMs({ status: 'arrived', landedAt: '2026-12-12 10:00' }),
    24 * 60 * 60 * 1000,
  );
  assert.equal(
    trackLandedCacheTtlMs({ status: 'arrived', landedAt: null }),
    60_000,
  );
  assert.equal(
    trackLandedCacheTtlMs({ status: 'en-route', landedAt: '2026-12-12 10:00' }),
    60_000,
  );
});

test('入参白名单：航迹接受 hex6/呼号/航班号及可选位置；运营/舱内至少一个标识', () => {
  assert.equal(validateVariflightTrack({ icao24: '780ab1' }).ok, true);
  assert.equal(validateVariflightTrack({ callsign: 'CES2501' }).ok, true);
  assert.equal(validateVariflightTrack({ fnum: 'MU2501' }).ok, true);
  assert.equal(validateVariflightTrack({ icao24: 'ZZZ' }).ok, false);
  assert.equal(
    validateVariflightTrack({ callsign: 'CES2501', lat: '91', lon: '121' }).ok,
    false,
  );
  assert.equal(mappedFlightNumber('CES2501'), 'MU2501');
  assert.equal(mappedFlightNumber('UNKNOWN1'), null);

  assert.equal(validateVariflightOps({ callsign: 'CES2501' }).ok, true);
  assert.equal(validateVariflightOps({}).ok, false);
  assert.equal(validateVariflightOps({ date: '2026/12/11' }).ok, false);

  assert.equal(validateVariflightCabin({ icao24: '780ab2' }).ok, true);
  assert.equal(validateVariflightCabin({ callsign: 'bad callsign' }).ok, false);

  assert.equal(validateVariflightAirportBoard({ code: 'ZSSS' }).ok, true);
  assert.equal(validateVariflightAirportBoard({ code: 'X' }).ok, false);
});

test('插件同时提供 dev/preview 挂载钩子，并注册健康检查与四类路由', () => {
  const plugin = variflightProxies();
  assert.equal(typeof plugin.configureServer, 'function');
  assert.equal(typeof plugin.configurePreviewServer, 'function');
  const routes = [...captureRoutes(plugin).keys()];
  assert.deepEqual(routes.sort(), [
    '/api/variflight/airport-board',
    '/api/variflight/cabin',
    '/api/variflight/health',
    '/api/variflight/ops',
    '/api/variflight/track',
  ]);
});

test('未配置时数据路由返回降级桩，不发起上游请求', async () => {
  const plugin = variflightProxies({ env: {} });
  const handlers = captureRoutes(plugin);
  const res = fakeRes();
  await handlers.get('/api/variflight/track')(
    loopbackReq('/?icao24=780ab1'),
    res,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    ok: false,
    degraded: true,
    reason: 'not-configured',
  });
});

test('仅备用 Aviation MCP 配置时，健康检查与数据路由仍启用', async () => {
  let upstreamCalls = 0;
  const upstreamClient = async () => {
    upstreamCalls += 1;
    return {
      lines: [
        { lat: 26.0, lon: 119.0 },
        { lat: 26.1, lon: 119.1 },
      ],
      status: 'flying',
    };
  };
  const env = {
    VARIFLIGHT_BACKUP_MCP_URL: 'https://backup.test',
    VARIFLIGHT_BACKUP_API_KEY: 'backup-secret',
  };
  const plugin = variflightProxies({ env, upstreamClient });
  const handlers = captureRoutes(plugin);

  const healthRes = fakeRes();
  await handlers.get('/api/variflight/health')(loopbackReq('/'), healthRes);
  const health = JSON.parse(healthRes.body);
  assert.equal(health.configured, true);
  assert.equal(health.backupEnabled, true);

  const trackRes = fakeRes();
  await handlers.get('/api/variflight/track')(
    loopbackReq('/?icao24=780ab1'),
    trackRes,
  );
  const track = JSON.parse(trackRes.body);
  assert.equal(trackRes.status, 200);
  assert.equal(track.ok, true);
  assert.equal(track.data.lines.length, 2);
  assert.equal(upstreamCalls, 1);
});

test('备用链路缺少对应工具时跳过，不连带熔断其它路由', async () => {
  const calls = { primary: 0, backup: 0 };
  const primaryClient = {
    callTool: async () => {
      calls.primary += 1;
      throw new Error('primary down');
    },
  };
  const backupClient = {
    callTool: async () => {
      calls.backup += 1;
      return {
        lines: [{ lat: 26.0, lon: 119.0 }],
        status: 'flying',
      };
    },
  };
  const env = {
    VARIFLIGHT_MCP_URL: 'https://x.test',
    VARIFLIGHT_MCP_TOKEN: 'secret',
    VARIFLIGHT_BACKUP_MCP_URL: 'https://backup.test',
    VARIFLIGHT_BACKUP_API_KEY: 'backup-secret',
  };
  const plugin = variflightProxies({
    env,
    sourceClients: { primary: primaryClient, backup: backupClient },
  });
  const handlers = captureRoutes(plugin);
  const track = handlers.get('/api/variflight/track');

  for (let i = 0; i < 3; i += 1) {
    const res = fakeRes();
    await track(loopbackReq(`/?icao24=780ab${i}`), res);
    assert.equal(JSON.parse(res.body).ok, false);
  }
  const openRes = fakeRes();
  await track(loopbackReq('/?icao24=780ab3'), openRes);
  const openBody = JSON.parse(openRes.body);
  assert.equal(openBody.ok, false);
  assert.equal(openBody.reason, 'circuit-open');
  assert.equal(calls.primary, 3, '主链路开路后不得再次调用');
  assert.equal(calls.backup, 0, '备用链路没有该工具，不得被调用');

  const healthRes = fakeRes();
  await handlers.get('/api/variflight/health')(loopbackReq('/'), healthRes);
  const health = JSON.parse(healthRes.body);
  assert.equal(health.breakers.primary.track.open, true);
  assert.equal(health.breakers.backup.track.open, false);
  assert.equal(health.breakers.primary.ops.open, false);
});

test('默认飞行日期按北京时间取，且机场大屏不注入 date', async () => {
  const values = [];
  const upstreamClient = async (routeKey, value) => {
    values.push([routeKey, value]);
    return routeKey === 'airport-board' ? [] : { currentFlight: 'MU5101' };
  };
  const plugin = variflightProxies({
    env: {
      VARIFLIGHT_MCP_URL: 'https://x.test',
      VARIFLIGHT_MCP_TOKEN: 'secret',
    },
    now: () => Date.parse('2026-12-11T17:00:00Z'),
    upstreamClient,
  });
  const handlers = captureRoutes(plugin);

  const opsRes = fakeRes();
  await handlers.get('/api/variflight/ops')(
    loopbackReq('/?callsign=MU5101'),
    opsRes,
  );
  assert.equal(JSON.parse(opsRes.body).ok, true);
  assert.equal(values[0][1].date, '2026-12-12');

  const boardRes = fakeRes();
  await handlers.get('/api/variflight/airport-board')(
    loopbackReq('/?code=ZSSS&out=0'),
    boardRes,
  );
  assert.equal(JSON.parse(boardRes.body).ok, true);
  assert.equal('date' in values[1][1], false);
});

test('对象投影全空时按 5 分钟负缓存 TTL 处理', async () => {
  let calls = 0;
  let nowMs = Date.parse('2026-12-11T17:00:00Z');
  const upstreamClient = async () => {
    calls += 1;
    return {};
  };
  const plugin = variflightProxies({
    env: {
      VARIFLIGHT_MCP_URL: 'https://x.test',
      VARIFLIGHT_MCP_TOKEN: 'secret',
    },
    now: () => nowMs,
    upstreamClient,
  });
  const handlers = captureRoutes(plugin);
  const cabin = handlers.get('/api/variflight/cabin');

  const first = fakeRes();
  await cabin(loopbackReq('/?callsign=MU5101'), first);
  const second = fakeRes();
  await cabin(loopbackReq('/?callsign=MU5101'), second);
  assert.equal(calls, 1, '空客舱结果应命中缓存而不是重复上游');
  assert.equal(JSON.parse(second.body).data.aircraftType, null);

  nowMs += 5 * 60_000 + 1;
  const third = fakeRes();
  await cabin(loopbackReq('/?callsign=MU5101'), third);
  assert.equal(calls, 2, '负缓存 5 分钟后应重新向上游查询，而不是锁 6 小时');
  assert.equal(isEmptyProjection('cabin', {}), true);
  assert.equal(isEmptyProjection('cabin', { seatInfo: { width: 18 } }), false);
  assert.equal(isEmptyProjection('ops', { impact: 'high' }), false);
  assert.equal(isEmptyProjection('track', { lines: [{ lat: 1 }] }), false);
});

test('Unknown tool 属能力不匹配，不打开上游熔断器', async () => {
  let calls = 0;
  const primaryClient = {
    callTool: async () => {
      calls += 1;
      const error = new Error('variflight mcp tool error');
      Object.defineProperty(error, 'code', { value: 'MCP_UNKNOWN_TOOL' });
      throw error;
    },
  };
  const env = {
    VARIFLIGHT_MCP_URL: 'https://x.test',
    VARIFLIGHT_MCP_TOKEN: 'secret',
  };
  const plugin = variflightProxies({
    env,
    sourceClients: { primary: primaryClient },
  });
  const handlers = captureRoutes(plugin);
  const track = handlers.get('/api/variflight/track');

  for (let i = 0; i < 5; i += 1) {
    const res = fakeRes();
    await track(loopbackReq(`/?icao24=780ac${i}`), res);
    assert.equal(JSON.parse(res.body).ok, false);
  }
  assert.equal(calls, 5, '能力错误不应触发熔断');

  const healthRes = fakeRes();
  await handlers.get('/api/variflight/health')(loopbackReq('/'), healthRes);
  assert.equal(JSON.parse(healthRes.body).breakers.primary.track.open, false);
});

test('非 GET/HEAD 请求返回 405；非法入参返回 400', async () => {
  const plugin = variflightProxies({ env: {} });
  const handlers = captureRoutes(plugin);

  const postRes = fakeRes();
  await handlers.get('/api/variflight/track')(
    loopbackReq('/?icao24=780ab1', 'POST'),
    postRes,
  );
  assert.equal(postRes.status, 405);

  const badRes = fakeRes();
  await handlers.get('/api/variflight/track')(
    loopbackReq('/?icao24=ZZZ'),
    badRes,
  );
  assert.equal(badRes.status, 400);
});

test('健康检查反映配置状态；熔断开路期间返回 circuit-open 降级桩', async () => {
  let upstreamCalls = 0;
  const throwingClient = async () => {
    upstreamCalls += 1;
    throw new Error('boom');
  };
  const env = {
    VARIFLIGHT_MCP_URL: 'https://x.test',
    VARIFLIGHT_MCP_TOKEN: 'secret',
  };
  const plugin = variflightProxies({ env, upstreamClient: throwingClient });
  const handlers = captureRoutes(plugin);

  const healthRes = fakeRes();
  await handlers.get('/api/variflight/health')(loopbackReq('/'), healthRes);
  const health = JSON.parse(healthRes.body);
  assert.equal(health.ok, true);
  assert.equal(health.configured, true);
  assert.deepEqual(health.routes.sort(), [
    'airport-board',
    'cabin',
    'ops',
    'track',
  ]);

  const track = handlers.get('/api/variflight/track');
  for (let i = 0; i < 3; i += 1) {
    const res = fakeRes();
    await track(loopbackReq('/?icao24=780ab1'), res);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).reason, 'upstream-error');
  }
  assert.equal(upstreamCalls, 3);

  const openRes = fakeRes();
  await track(loopbackReq('/?icao24=780ab1'), openRes);
  assert.deepEqual(JSON.parse(openRes.body), {
    ok: false,
    degraded: true,
    reason: 'circuit-open',
  });
  assert.equal(upstreamCalls, 3, '开路期间不得再次调用上游');
});

test('缓存命中时第二次请求直接返回 cached:true，不再调用上游', async () => {
  let upstreamCalls = 0;
  const client = async () => {
    upstreamCalls += 1;
    return { points: [] };
  };
  const plugin = variflightProxies({
    env: {
      VARIFLIGHT_MCP_URL: 'https://x.test',
      VARIFLIGHT_MCP_TOKEN: 'secret',
    },
    upstreamClient: client,
  });
  const handlers = captureRoutes(plugin);
  const track = handlers.get('/api/variflight/track');

  const first = fakeRes();
  await track(loopbackReq('/?icao24=780ab1'), first);
  const second = fakeRes();
  await track(loopbackReq('/?icao24=780ab1'), second);

  assert.equal(upstreamCalls, 1);
  assert.equal(JSON.parse(first.body).cached, undefined);
  assert.equal(JSON.parse(second.body).cached, true);
});

test('航迹与当前 ADS-B 位置相距超过 100 km 时判定错配并走负缓存', async () => {
  let upstreamCalls = 0;
  const client = async () => {
    upstreamCalls += 1;
    return {
      lines: [{ lat: 39.9, lon: 116.4 }],
      flight_flow: [],
      status: 'en-route',
    };
  };
  const plugin = variflightProxies({
    env: {
      VARIFLIGHT_MCP_URL: 'https://x.test',
      VARIFLIGHT_MCP_TOKEN: 'secret',
    },
    upstreamClient: client,
  });
  const handlers = captureRoutes(plugin);
  const track = handlers.get('/api/variflight/track');

  const first = fakeRes();
  await track(loopbackReq('/?callsign=CES2501&lat=31.14&lon=121.30'), first);
  const second = fakeRes();
  await track(loopbackReq('/?callsign=CES2501&lat=31.14&lon=121.30'), second);

  assert.equal(upstreamCalls, 1);
  assert.equal(JSON.parse(first.body).reason, 'flight-mismatch');
  assert.equal(JSON.parse(first.body).data, null);
  assert.equal(JSON.parse(second.body).cached, true);
});

test('可达但为空的结果按负缓存复用，第二次不回源', async () => {
  let upstreamCalls = 0;
  const client = async () => {
    upstreamCalls += 1;
    return { empty: true, points: [] };
  };
  const plugin = variflightProxies({
    env: {
      VARIFLIGHT_MCP_URL: 'https://x.test',
      VARIFLIGHT_MCP_TOKEN: 'secret',
    },
    upstreamClient: client,
  });
  const handlers = captureRoutes(plugin);
  const ops = handlers.get('/api/variflight/ops');

  const first = fakeRes();
  await ops(loopbackReq('/?callsign=CES2501'), first);
  const second = fakeRes();
  await ops(loopbackReq('/?callsign=CES2501'), second);

  assert.equal(upstreamCalls, 1);
  assert.equal(JSON.parse(second.body).cached, true);
});

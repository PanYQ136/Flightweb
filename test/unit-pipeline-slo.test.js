import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resetSourceHealth,
  runSourceChain,
  sourceMetricsSnapshot,
} from '../server/providers/common/source-chain.js';
import {
  PIPELINE_SLO,
  sourceHealthProxy,
} from '../server/providers/common/source-health.js';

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
      for (const [key, value] of Object.entries(headers))
        this.headers[String(key).toLowerCase()] = String(value);
    },
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value);
    },
    end(body) {
      this.body = body ?? null;
    },
  };
}

const loopbackReq = (url) => ({
  method: 'GET',
  url,
  headers: { host: '127.0.0.1:4320' },
  socket: { remoteAddress: '127.0.0.1' },
  resume() {},
});

function captureHandler(plugin, route) {
  let handler = null;
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        if (path === route) handler = fn;
      },
    },
  });
  assert.ok(handler, `应挂载 ${route}`);
  return handler;
}

test('source-chain metrics count success, failure and cooldown skips', async () => {
  resetSourceHealth();
  await runSourceChain({
    capability: 'route',
    sources: [
      {
        id: 'primary',
        cooldownMs: 60_000,
        run: async () => {
          throw new Error('HTTP 502');
        },
      },
      { id: 'backup', run: async () => ({ origin: 'ZSSS' }) },
    ],
  });
  await runSourceChain({
    capability: 'route',
    sources: [
      { id: 'primary', run: async () => ({ origin: 'never' }) },
      { id: 'backup', run: async () => ({ origin: 'ZGSZ' }) },
    ],
  });

  const rows = sourceMetricsSnapshot();
  const primary = rows.find((row) => row.source === 'primary');
  const backup = rows.find((row) => row.source === 'backup');
  assert.equal(primary.attempts, 1);
  assert.equal(primary.failed, 1);
  assert.equal(primary.skippedCooldown, 1);
  assert.equal(backup.attempts, 2);
  assert.equal(backup.ok, 2);
  assert.ok(backup.totalDurationMs >= 0);
  resetSourceHealth();
});

test('health endpoint exposes SLO constants and cumulative metrics', async () => {
  resetSourceHealth();
  await runSourceChain({
    capability: 'route',
    sources: [{ id: 'primary', run: async () => ({ origin: 'ZSSS' }) }],
  });
  const handler = captureHandler(sourceHealthProxy(), '/api/sources/health');
  const res = fakeRes();
  await handler(loopbackReq('/api/sources/health'), res);
  assert.equal(res.status, 200);
  const body = JSON.parse(String(res.body));
  assert.equal(body.slo.pollIntervalMs, PIPELINE_SLO.pollIntervalMs);
  assert.equal(body.slo.snapshotStaleMs, 600_000);
  assert.equal(body.metrics[0].ok, 1);
  resetSourceHealth();
});

test('metrics endpoint emits Prometheus text for source attempts', async () => {
  resetSourceHealth();
  await runSourceChain({
    capability: 'route',
    sources: [{ id: 'primary', run: async () => ({ origin: 'ZSSS' }) }],
  });
  const handler = captureHandler(sourceHealthProxy(), '/api/metrics');
  const res = fakeRes();
  await handler(loopbackReq('/api/metrics'), res);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/plain/);
  const text = String(res.body);
  assert.match(text, /flightweb_up 1/);
  assert.match(text, /flightweb_slo_poll_interval_seconds 30/);
  assert.match(
    text,
    /flightweb_source_attempts_total\{capability="route",source="primary",result="ok"\} 1/,
  );
  resetSourceHealth();
});

test('metrics endpoint closes remote access and honors bearer token', async () => {
  const previous = process.env.FLIGHTWEB_METRICS_TOKEN;
  delete process.env.FLIGHTWEB_METRICS_TOKEN;
  try {
    const handler = captureHandler(sourceHealthProxy(), '/api/metrics');

    const remote = fakeRes();
    await handler(
      {
        ...loopbackReq('/api/metrics'),
        headers: { host: 'flightweb.local:4325' },
        socket: { remoteAddress: '10.0.0.5' },
      },
      remote,
    );
    assert.equal(
      remote.status,
      403,
      'no token + non-loopback must fail closed',
    );

    process.env.FLIGHTWEB_METRICS_TOKEN = 'ops-secret';
    const denied = fakeRes();
    await handler(loopbackReq('/api/metrics'), denied);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers['www-authenticate'], 'Bearer');

    const allowed = fakeRes();
    await handler(
      {
        ...loopbackReq('/api/metrics'),
        headers: {
          host: '127.0.0.1:4320',
          authorization: 'Bearer ops-secret',
        },
      },
      allowed,
    );
    assert.equal(allowed.status, 200);
    assert.match(String(allowed.body), /flightweb_up 1/);

    const headerToken = fakeRes();
    await handler(
      {
        ...loopbackReq('/api/metrics'),
        headers: {
          host: '127.0.0.1:4320',
          'x-metrics-token': 'ops-secret',
        },
      },
      headerToken,
    );
    assert.equal(headerToken.status, 200);
  } finally {
    if (previous === undefined) delete process.env.FLIGHTWEB_METRICS_TOKEN;
    else process.env.FLIGHTWEB_METRICS_TOKEN = previous;
  }
});

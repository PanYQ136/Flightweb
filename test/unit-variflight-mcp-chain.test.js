/**
 * Full MCP -> extract -> project -> HTTP-chain regression for rotation rows.
 *
 * The real Variflight account has no live sample in this environment, so this
 * fixture deliberately covers the three shapes the vendor dictionary allows:
 * canonical fields, alias fields, and a row with no flight identity at all.
 * Replace the JSON with a captured `tools/call` payload when a live sample is
 * available; the assertions should remain the same.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVariflightMcpClient } from '../server/providers/aircraft/variflight-mcp.js';
import { variflightProxies } from '../server/providers/aircraft/variflight.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/variflight-rotation.json', import.meta.url),
    'utf8',
  ),
);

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
      for (const [key, value] of Object.entries(headers)) {
        this.headers[String(key).toLowerCase()] = String(value);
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

function loopbackReq(url) {
  return {
    method: 'GET',
    url,
    headers: { host: '127.0.0.1:4300' },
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

function fakeResponse(status, body, headers = {}) {
  const map = new Map(
    Object.entries(headers).map(([key, value]) => [
      key.toLowerCase(),
      String(value),
    ]),
  );
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null },
    async text() {
      return body;
    },
  };
}

test('完整 MCP 链路：rotation 别名归一化并为无航班号行补摘要', async () => {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.method);
    if (body.method === 'initialize') {
      return fakeResponse(
        200,
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            serverInfo: { name: 'fixture', version: '0' },
          },
        }),
        {
          'content-type': 'application/json',
          'mcp-session-id': 'fixture-session',
        },
      );
    }
    if (body.method === 'notifications/initialized') {
      return fakeResponse(202, '');
    }
    if (body.method === 'tools/call') {
      assert.equal(body.params.name, 'getAircraftRotation');
      return fakeResponse(
        200,
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ kind: 'entity', item: fixture }),
              },
            ],
          },
        }),
        { 'content-type': 'application/json' },
      );
    }
    throw new Error(`unexpected method ${body.method}`);
  };
  const primary = createVariflightMcpClient({
    endpoint: 'https://fixture.test/mcp',
    auth: { type: 'bearer', value: 'fixture-token' },
    fetchImpl,
  });
  const plugin = variflightProxies({
    env: {
      VARIFLIGHT_MCP_URL: 'https://fixture.test/mcp',
      VARIFLIGHT_MCP_TOKEN: 'fixture-token',
    },
    sourceClients: { primary },
  });
  const handler = captureRoutes(plugin).get('/api/variflight/ops');
  const res = fakeRes();
  await handler(loopbackReq('/?callsign=MU5101&dep=SHA&arr=PEK'), res);

  const body = JSON.parse(res.body);
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(calls, [
    'initialize',
    'notifications/initialized',
    'tools/call',
  ]);

  const rows = body.data.predecessorFlights;
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], {
    flightNumber: 'MU5100',
    departureCode: 'PEK',
    arrivalCode: 'SHA',
  });
  assert.equal(rows[1].flightNumber, 'MU5102');
  assert.equal(rows[1].departureCode, 'CAN');
  assert.equal(rows[1].arrivalCode, 'SZX');
  assert.equal(rows[2].flightNumber, 'MU5104');
  assert.equal(rows[2].departureCode, 'SHA');
  assert.equal(rows[2].arrivalCode, 'PEK');
  assert.equal(rows[3].summary, '备降后补班 · B-1234');
  assert.equal(rows[3].flightNumber, undefined);
});

/**
 * Variflight MCP client: session handshake, session-id reuse, embedded JSON
 * extraction, generic upstream errors and server-side header isolation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVariflightMcpClient } from '../server/providers/aircraft/variflight-mcp.js';

function fakeResponse(body, { status = 200, sessionId } = {}) {
  const headers = new Map();
  if (sessionId) headers.set('mcp-session-id', sessionId);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    text: async () => body,
  };
}

function recordFetch(requests, responder) {
  return async (url, options) => {
    requests.push({ url, options });
    return responder(requests.length);
  };
}

test('客户端完成 initialize 握手、复用 session id，并解析工具文本中的 JSON', async () => {
  const requests = [];
  const fetchImpl = recordFetch(requests, (index) => {
    if (index === 1) {
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
        {
          sessionId: 'sess-test',
        },
      );
    }
    if (index === 2) {
      return fakeResponse(JSON.stringify({ jsonrpc: '2.0', result: {} }));
    }
    return fakeResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: {
          content: [
            {
              type: 'text',
              text: '结果数据（JSON）：{"lines":[{"lat":39.9,"lon":116.4}]}',
            },
          ],
        },
      }),
    );
  });

  const client = createVariflightMcpClient({
    endpoint: 'https://mcp.test',
    auth: { type: 'bearer', value: 'secret-token' },
    fetchImpl,
  });

  const payload = await client.callTool('getAirportFlightBoard', {
    local: 'PEK',
    out: '0',
  });
  assert.deepEqual(payload.lines, [{ lat: 39.9, lon: 116.4 }]);

  const [init, notification, toolCall] = requests;
  assert.equal(init.options.headers.Authorization, 'Bearer secret-token');
  assert.equal(notification.options.headers['Mcp-Session-Id'], 'sess-test');
  assert.equal(toolCall.options.headers['Mcp-Session-Id'], 'sess-test');
  assert.equal(toolCall.options.headers['MCP-Protocol-Version'], '2025-03-26');
  assert.deepEqual(
    toolCall.options.params ?? JSON.parse(toolCall.options.body).params,
    {
      name: 'getAirportFlightBoard',
      arguments: { local: 'PEK', out: '0' },
    },
  );
});

test('通知返回 202 空 body 时握手继续，后续 tools/call 正常', async () => {
  const requests = [];
  const fetchImpl = recordFetch(requests, (index) => {
    if (index === 1) {
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
        { sessionId: 'sess-202' },
      );
    }
    if (index === 2) {
      return fakeResponse('', { status: 202, sessionId: 'sess-202' });
    }
    return fakeResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: {
          content: [{ type: 'text', text: '结果数据（JSON）：{"ok":true}' }],
        },
      }),
    );
  });
  const client = createVariflightMcpClient({
    endpoint: 'https://mcp.test',
    auth: { type: 'bearer', value: 'token' },
    fetchImpl,
  });

  const payload = await client.callTool('getTodayDate', {});
  assert.deepEqual(payload, { ok: true });

  const notification = JSON.parse(requests[1].options.body);
  assert.equal(notification.id, undefined);
  assert.equal(notification.method, 'notifications/initialized');
  assert.equal(requests[2].options.headers['Mcp-Session-Id'], 'sess-202');
});

test('工具负载 kind=entity/collection 在客户端边界解包', async () => {
  const requests = [];
  const fetchImpl = recordFetch(requests, (index) => {
    if (index === 1) {
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
        { sessionId: 'sess-kind' },
      );
    }
    if (index === 2) {
      return fakeResponse('', { status: 202, sessionId: 'sess-kind' });
    }
    if (index === 3) {
      return fakeResponse(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          result: {
            content: [
              {
                type: 'text',
                text: '结果数据（JSON）：{"kind":"entity","item":{"aircraftNumber":"B6848"}}',
              },
            ],
          },
        }),
      );
    }
    return fakeResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        result: {
          content: [
            {
              type: 'text',
              text: '结果数据（JSON）：{"kind":"collection","items":[{"flightNumber":"CA1215"}]}',
            },
          ],
        },
      }),
    );
  });
  const client = createVariflightMcpClient({
    endpoint: 'https://mcp.test',
    auth: { type: 'bearer', value: 'token' },
    fetchImpl,
  });

  assert.deepEqual(await client.callTool('getAircraftRotation', {}), {
    aircraftNumber: 'B6848',
  });
  assert.deepEqual(await client.callTool('getAirportFlightBoard', {}), [
    { flightNumber: 'CA1215' },
  ]);
});

test('优先使用 structuredContent，不把对象负载拼成文本', async () => {
  const requests = [];
  const fetchImpl = recordFetch(requests, (index) => {
    if (index === 1)
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
      );
    if (index === 2)
      return fakeResponse(JSON.stringify({ jsonrpc: '2.0', result: {} }));
    return fakeResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: {
          structuredContent: {
            kind: 'entity',
            item: { aircraftNumber: 'B6848' },
          },
          content: [{ type: 'text', text: '[object Object]' }],
        },
      }),
    );
  });
  const client = createVariflightMcpClient({
    endpoint: 'https://mcp.test',
    auth: { type: 'bearer', value: 'token' },
    fetchImpl,
  });

  assert.deepEqual(await client.callTool('getAircraftRotation', {}), {
    aircraftNumber: 'B6848',
  });
});

test('Unknown tool 抛通用消息并附带 MCP_UNKNOWN_TOOL 错误码', async () => {
  const fetchImpl = recordFetch([], (index) => {
    if (index === 1)
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
      );
    if (index === 2)
      return fakeResponse(JSON.stringify({ jsonrpc: '2.0', result: {} }));
    return fakeResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: {
          isError: true,
          content: [
            { type: 'text', text: 'Unknown tool: getAircraftRotation' },
          ],
        },
      }),
    );
  });
  const client = createVariflightMcpClient({
    endpoint: 'https://mcp.test',
    auth: { type: 'bearer', value: 'token' },
    fetchImpl,
  });

  await assert.rejects(
    () => client.callTool('getAircraftRotation', {}),
    (error) =>
      error.code === 'MCP_UNKNOWN_TOOL' &&
      /variflight mcp tool error/.test(error.message),
  );
});

test('tools/call 收到 404 时重建 session 并重试一次', async () => {
  const requests = [];
  const fetchImpl = recordFetch(requests, (index) => {
    if (index === 1)
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
        { sessionId: 'sess-old' },
      );
    if (index === 2)
      return fakeResponse('', { status: 202, sessionId: 'sess-old' });
    if (index === 3) return fakeResponse('', { status: 404 });
    if (index === 4)
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 4, result: {} }),
        { sessionId: 'sess-new' },
      );
    if (index === 5)
      return fakeResponse('', { status: 202, sessionId: 'sess-new' });
    return fakeResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        result: { content: [{ type: 'text', text: '{"ok":true}' }] },
      }),
    );
  });
  const client = createVariflightMcpClient({
    endpoint: 'https://mcp.test',
    auth: { type: 'bearer', value: 'token' },
    fetchImpl,
  });

  assert.deepEqual(await client.callTool('getTodayDate', {}), { ok: true });
  assert.equal(requests.length, 6);
  assert.equal(requests[3].options.headers['Mcp-Session-Id'], undefined);
  assert.equal(
    requests[3].options.headers['MCP-Protocol-Version'],
    undefined,
    '重建会话时不能携带上一会话协商的版本号',
  );
  assert.equal(requests[5].options.headers['Mcp-Session-Id'], 'sess-new');
});

test('备用链路使用 X-API-Key；HTTP 失败只抛通用错误，不泄露密钥', async () => {
  const requests = [];
  const fetchImpl = recordFetch(requests, () =>
    fakeResponse('internal', { status: 500 }),
  );
  const client = createVariflightMcpClient({
    endpoint: 'https://backup.test',
    auth: { type: 'api-key', value: 'backup-key' },
    fetchImpl,
  });

  await assert.rejects(
    () => client.callTool('getTodayDate', {}),
    /variflight mcp http 500/,
  );
  assert.equal(requests[0].options.headers['X-API-Key'], 'backup-key');
  assert.ok(!String(requests[0].options.body).includes('backup-key'));
});

test('tools/call 返回 isError 时抛通用上游错误', async () => {
  const requests = [];
  const fetchImpl = recordFetch(requests, (index) => {
    if (index === 1)
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
      );
    if (index === 2)
      return fakeResponse(JSON.stringify({ jsonrpc: '2.0', result: {} }));
    return fakeResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: { isError: true, content: [{ type: 'text', text: 'failed' }] },
      }),
    );
  });
  const client = createVariflightMcpClient({
    endpoint: 'https://mcp.test',
    auth: { type: 'bearer', value: 'token' },
    fetchImpl,
  });

  await assert.rejects(
    () => client.callTool('getFlightTrackDetail', {}),
    /variflight mcp tool error/,
  );
});

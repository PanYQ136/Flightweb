/**
 * Variflight MCP Streamable-HTTP client.
 *
 * The client stays server-side: endpoint and authorization header are supplied
 * by `resolveVariflightConfig`, never copied to the frontend bundle, response
 * bodies or logs. Errors carry a generic status message only; upstream detail
 * must not leak credentials.
 */

const PROTOCOL_VERSION = '2025-03-26';

/**
 * @param {string} contentType
 * @param {string} text
 * @returns {Array<Record<string, unknown>>}
 */
function parseRpcMessages(contentType, text) {
  const messages = [];
  if (!text.trim()) return messages;

  if (contentType?.includes('text/event-stream')) {
    let data = '';
    for (const raw of text.split(/\r?\n/)) {
      if (raw.startsWith('data:')) data += raw.slice(5).trim();
      else if (raw === '' && data) {
        messages.push(JSON.parse(data));
        data = '';
      }
    }
    if (data) messages.push(JSON.parse(data));
    return messages;
  }

  messages.push(JSON.parse(text));
  return messages;
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function extractEmbeddedJson(text) {
  const firstJsonChar = text.search(/[{[]/);
  if (firstJsonChar < 0) return null;
  try {
    return JSON.parse(text.slice(firstJsonChar));
  } catch {
    return null;
  }
}

/**
 * 飞常准 MCP 统一用 `{kind:'entity', item}` 或 `{kind:'collection', items}`
 * 包装业务负载；下游投影函数消费的是内层字段，因此在客户端边界统一解包。
 * 其他形状原样返回，避免影响非包装工具。
 * @param {unknown} payload
 * @returns {unknown}
 */
function unwrapToolPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  if (
    payload.kind === 'entity' &&
    payload.item &&
    typeof payload.item === 'object'
  ) {
    return payload.item;
  }
  if (payload.kind === 'collection' && Array.isArray(payload.items)) {
    return payload.items;
  }
  return payload;
}

/**
 * @param {Record<string, unknown>} result
 * @returns {Error & {code?: string}}
 */
function createToolError(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const message = blocks
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join(' ')
    .trim();
  const error = new Error('variflight mcp tool error');
  if (/unknown tool/i.test(message)) {
    Object.defineProperty(error, 'code', { value: 'MCP_UNKNOWN_TOOL' });
  }
  return error;
}

/**
 * @param {Record<string, unknown>} result
 * @returns {unknown}
 */
function extractToolPayload(result) {
  if (result?.isError === true) throw createToolError(result);
  if (
    result?.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
  ) {
    return unwrapToolPayload(result.structuredContent);
  }
  const blocks = Array.isArray(result?.content) ? result.content : null;
  if (!blocks) return result ?? null;

  const textBlocks = blocks.filter((block) => block?.type === 'text');
  const text = textBlocks.map((block) => String(block.text ?? '')).join('\n');
  if (!text) return blocks;

  return unwrapToolPayload(extractEmbeddedJson(text) ?? text);
}

/**
 * @param {object} options
 * @param {string} options.endpoint
 * @param {{type:'bearer'|'api-key', value:string}} options.auth
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createVariflightMcpClient({ endpoint, auth, fetchImpl }) {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  let sessionId = null;
  let negotiatedProtocolVersion = null;
  let nextId = 1;
  let initPromise = null;

  function authHeaders() {
    if (auth.type === 'bearer') {
      return { Authorization: `Bearer ${auth.value}` };
    }
    return { 'X-API-Key': auth.value };
  }

  /**
   * @param {Record<string, unknown>} body
   * @param {AbortSignal} [signal]
   * @returns {Promise<{message: Record<string, unknown>, sessionId: string|null}>}
   */
  function buildHeaders() {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...authHeaders(),
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    if (negotiatedProtocolVersion) {
      headers['MCP-Protocol-Version'] = negotiatedProtocolVersion;
    }
    return headers;
  }

  async function rpc(body, signal, retried = false) {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify(body),
      signal,
    });
    if (response.status === 404 && !retried && body.method !== 'initialize') {
      sessionId = null;
      negotiatedProtocolVersion = null;
      initPromise = null;
      await ensureInitialized();
      return rpc(body, signal, true);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`variflight mcp http ${response.status}`);
    }
    const contentType = response.headers?.get?.('content-type') ?? '';
    const messages = parseRpcMessages(contentType, text);
    const message =
      body.id != null
        ? (messages.find((item) => item.id === body.id) ?? messages[0])
        : messages[0];
    if (!message) throw new Error('variflight mcp empty response');
    if (message.error) throw new Error('variflight mcp rpc error');

    sessionId = response.headers?.get?.('mcp-session-id') ?? sessionId;
    return { message, sessionId };
  }

  /**
   * JSON-RPC 通知没有 id，MCP Streamable HTTP 服务端按规范返回 202/204 且
   * 允许空 body。这里只校验 HTTP 成功，不要求 JSON-RPC 响应；若服务端仍
   * 返回了带 error 的 JSON，则按错误处理。
   * @param {Record<string, unknown>} body
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async function notify(body, signal) {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`variflight mcp http ${response.status}`);
    }
    sessionId = response.headers?.get?.('mcp-session-id') ?? sessionId;
    if (!text.trim()) return;
    const contentType = response.headers?.get?.('content-type') ?? '';
    const messages = parseRpcMessages(contentType, text);
    if (messages[0]?.error) throw new Error('variflight mcp rpc error');
  }

  async function ensureInitialized() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const initSignal = AbortSignal.timeout(8000);
      try {
        const { message } = await rpc(
          {
            jsonrpc: '2.0',
            id: nextId++,
            method: 'initialize',
            params: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: 'flight-web', version: '0.0.0' },
            },
          },
          initSignal,
        );
        negotiatedProtocolVersion =
          String(message.result?.protocolVersion ?? PROTOCOL_VERSION) ||
          PROTOCOL_VERSION;
        await notify(
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          initSignal,
        );
      } catch (error) {
        initPromise = null;
        throw error;
      }
    })();
    return initPromise;
  }

  /**
   * @param {string} toolName
   * @param {Record<string, unknown>} args
   * @param {AbortSignal} [signal]
   * @returns {Promise<unknown>}
   */
  async function callTool(toolName, args, signal) {
    await ensureInitialized();
    const { message } = await rpc(
      {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      },
      signal,
    );
    const result = /** @type {Record<string, unknown>} */ (
      message.result ?? {}
    );
    return extractToolPayload(result);
  }

  return { callTool };
}

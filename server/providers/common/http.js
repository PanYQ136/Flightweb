import {
  readResponseTextCapped,
  readResponseJsonCapped,
  readResponseBytesCapped,
  coalesceProxyRequest,
} from '../../../src/sources/httpBody.js';

export {
  readResponseTextCapped,
  readResponseJsonCapped,
  readResponseBytesCapped,
  coalesceProxyRequest,
};

/**
 * { tooLarge, text } flavour of the shared byte-capped reader.
 *
 * D-2：server 侧不再自写一份流式封顶读取——本函数只是 common/http.js 统一
 * 实现（readResponseTextCapped，源自 src/sources/httpBody.js）的薄包装，
 * 把 RESPONSE_TOO_LARGE 异常转成 { tooLarge: true, text: '' }，其余异常照抛。
 * 字节口径（TextEncoder 字节数而非字符数）与共享实现一致。
 * @param {Response} upstream - fetch() response.
 * @param {number} maxBytes - hard ceiling on decoded bytes.
 * @returns {Promise<{tooLarge: boolean, text: string}>}
 */
export async function readCappedResponseText(upstream, maxBytes, signal) {
  try {
    const text = await readResponseTextCapped(upstream, maxBytes, signal);
    return { tooLarge: false, text };
  } catch (error) {
    if (error?.code === 'RESPONSE_TOO_LARGE')
      return { tooLarge: true, text: '' };
    throw error;
  }
}

/**
 * 统一的 JSON 响应头写入：四处 provider 各自实现过同一段 header 逻辑，
 * 这里收成一份，避免 Content-Type/Cache-Control 在某处漂移。
 */
function writeJsonHead(res, status, headers) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [name, value] of Object.entries(headers)) {
    if (value != null) res.setHeader(name, String(value));
  }
}

/**
 * 发 JSON 响应：body 为对象或已序列化的字符串；HEAD 只回头。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string|number|null|undefined>} [headers]
 */
export function sendJson(req, res, status, body, headers = {}) {
  const payload =
    body === undefined
      ? undefined
      : typeof body === 'string'
        ? body
        : JSON.stringify(body);
  writeJsonHead(res, status, headers);
  res.end(req?.method === 'HEAD' ? undefined : payload);
}

/**
 * tracks 代理把 HEAD 标记挂在 `res.requestMethod` 上（请求预处理阶段写入），
 * 这里保留该口径，文本已由调用方序列化。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} text
 * @param {Record<string, string|number|null|undefined>} [headers]
 */
export function sendJsonText(res, status, text, headers = {}) {
  writeJsonHead(res, status, headers);
  res.end(res.requestMethod === 'HEAD' ? undefined : text);
}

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

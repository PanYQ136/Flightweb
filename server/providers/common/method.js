/**
 * server/providers/common/method.js — 只读代理的 HTTP 方法门禁。
 *
 * 生产 server.mjs 会在最外层拦掉非 GET/HEAD，但 Vite dev/preview 直接挂
 * provider middleware，不能依赖外层兜底。所有天气代理统一走这里，避免
 * POST/PUT 触发上游抓取或占用限流额度。HEAD 与 GET 同语义但不写响应体。
 */

/** @returns {boolean} true 表示已拒绝并写完响应，调用方应立即 return。 */
export function admitReadMethod(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  res.writeHead(405, {
    'content-type': 'text/plain; charset=utf-8',
    allow: 'GET, HEAD',
    'x-content-type-options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : 'Method Not Allowed');
  return true;
}

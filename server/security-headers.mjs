/**
 * 基础安全响应头（R26）。
 *
 * 生产入口 `server.mjs` 可以用 `HOST=0.0.0.0` 暴露到局域网或经 Nginx 反代；
 * 此前除个别 imagery provider 自带 `nosniff` 外整站没有安全头。这里把策略收敛
 * 成一个零依赖模块，由 `server.mjs` 的 `handleRequest` 在最早时机统一写入，
 * 让静态页、API、照片与错误响应都带上同一组头。
 *
 * CSP 先以 `Content-Security-Policy-Report-Only` 下发：Cesium 的 WebGL worker、
 * blob 贴图与第三方瓦片域名一旦漏列，只会产生控制台报告而不会白屏；观察稳定后
 * 再考虑切成强制策略。`X-Frame-Options` 不依赖 CSP，直接生效。
 */

/**
 * 前端运行时会访问的外部来源（与 `src/maps/imagery.js`、`src/maps/terrain.js`、
 * `src/adapter/cesium/cityBuildings.js`、地形代理保持一致）：Esri 全球影像、
 * 高德卫星、天地图（直连兜底）、NASA GIBS、Re:Earth 地形/建筑服务，以及可选配置的 Cesium ion。
 */
const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://server.arcgisonline.com https://*.is.autonavi.com https://*.tianditu.gov.cn https://gibs.earthdata.nasa.gov https://*.cesium.com https://buildings.reearth.land https://sentinel-cogs.s3.us-west-2.amazonaws.com https://*.youtube.com https://*.ytimg.com",
  "media-src 'self' blob: https:",
  "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com",
  "connect-src 'self' https://terrain.reearth.land https://buildings.reearth.land https://*.cesium.com",
  "worker-src 'self' blob:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * 注意：不关闭 `geolocation`，应用保留了“定位到我”的兼容能力
 * （`src/compat/legacyCapabilities.js`）。其余未使用的高危权限显式拒绝。
 */
export const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), payment=(), usb=()',
  'content-security-policy-report-only': CSP_REPORT_ONLY,
});

/**
 * 在任何响应写出之前把安全头挂到 `res` 上。`writeHead(status, headers)` 会与
 * `setHeader` 已写入的头合并，因此后续各分支无需重复设置。
 * @param {import('node:http').ServerResponse} res
 */
export function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

# 安全边界（R26）

FlightWeb 是个人自用、无登录系统的本地实时航班工具。安全模型的目标不是对外提供
多租户服务，而是**保证默认只在回环地址可用，并在确需局域网/远程访问时把暴露面收窄**。

## 1. 默认边界

| 项 | 当前实现 | 验证 |
|---|---|---|
| 监听地址 | `server.mjs` 默认 `HOST = process.env.HOST || '127.0.0.1'`；Vite dev/preview 固定 `127.0.0.1:4325` 且 `strictPort` | `verify:boundaries` 静态断言 + `unit-port.test.js` |
| 局域网暴露 | 仅显式 `HOST=0.0.0.0`（或具体网卡 IP）时监听外部；README 明确标注仅暴露到局域网 | `server.mjs` 注释与 README 运行段 |
| 反代信任 | `FLIGHTWEB_TRUST_PROXY` 只接受**具体反代出口 IP**（逗号分隔），拒绝 `1/true`；本机回环反代自动可信 | `server/providers/common/*` 与单测；README 反代示例 |
| 跨站消耗密钥 | API 默认严格同源（浏览器 `Origin`/`Sec-Fetch-Site` 校验），回环工具/实时通道内部 fetch 放行；`admitSameSiteKeyless` 拦截跨站驱动 | `unit-server-hardening.test.js` |
| 指标端点 | `/api/metrics`、`/api/sources/health`：设 `FLIGHTWEB_METRICS_TOKEN` 时需 `Authorization: Bearer` 或 `x-metrics-token`，否则只允许回环；timingSafeEqual 比对，不接受 query token | `unit-pipeline-slo.test.js` / `unit-server-hardening.test.js` |
| 工具链静态文件 | `/tools/**` 默认 404，仅 `FLIGHTWEB_EXPOSE_TOOLS=1` 显式开放 | `verify:boundaries` + `server.mjs` |
| 安全响应头 | 所有响应统一 `applySecurityHeaders`（见 `server/security-headers.mjs`） | `unit-security-headers.test.js` |
| 密钥与凭证 | `.env.local`、`.env.*.local`、`data/opensky-credentials.json` 均在 `.gitignore`；仅 `.env.example` 入库 | `verify:boundaries` |
| 受限/大资产 | `public/models/**`、`public/terrain/**`、Bluebell 涂装不入库；本机 `.git/info/exclude` 兜底 | `verify:boundaries` + 推送后远端核验 |
| 前端可见变量 | 所有 `VITE_*` 会打进前端包；天图/高德 key 只作公开标识，依赖域名/配额限制；服务端密钥无 `VITE_` 前缀 | `.env.example` 注释与 README |

## 2. 远程访问安全清单（确需时）

1. **保持 Node 监听回环**：`HOST` 不设或设为 `127.0.0.1`，由同机反向代理（Nginx/Caddy）
   对外提供 HTTPS，不要把 4325 直接映射到公网。
2. **反向代理前加访问认证**（Basic Auth / Cloudflare Access / Tailscale 等），FlightWeb
   自身没有登录态，不能裸露公网。
3. **精确配置反代 IP**：跨机反代设 `FLIGHTWEB_TRUST_PROXY=<该机内网 IP>`，不要写
   `1`/`true`/网段；只转发单值 `X-Forwarded-Host` 与 http/https 的 `X-Forwarded-Proto`。
4. **设置指标令牌**：`FLIGHTWEB_METRICS_TOKEN=<随机长串>`；反向代理不要公开
   `/api/metrics`、`/api/sources/health`。
5. **不要开启** `FLIGHTWEB_EXPOSE_TOOLS=1`；确需看工具文档请用本机。
6. **检查 `.env.local` 权限**：只放本机，确认 `git status` 不出现它；`VITE_*` key 视为公开。
7. **定时跑边界审计**：`npm run verify:boundaries`，并在每次推送后核验远端受限路径为 0。

## 3. 自动审计

```powershell
npm run verify:boundaries
```

`tools/audit-repo-boundaries.mjs` 检查：已跟踪文件不得命中
`public/models/`、`public/terrain/`、Bluebell、`.env.local`、`.env.*.local`、
`data/opensky-credentials.json`、私钥后缀；`.gitignore` 规则齐全；仅
`.env.example` 被跟踪；`server.mjs` 默认回环且 `/tools` 需显式开关。
`verify:boundaries` 已接入 `npm run ci` 与 GitHub Actions `Repo boundary audit` 步骤。
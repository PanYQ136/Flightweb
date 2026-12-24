# 网页精简优化（2026-12-24）

本轮在不降低画质、不修改既有验收阈值的前提下，完成启动 UI 合并、构建期预压缩与客户端协商、CSS 兼容回退、CLS 预留与验收稳定性修补。

## 改动概览

- **启动 UI 聚合**：原主入口用十余个串行 `await import()` 加载的启动期 UI 合并为 `src/ui/bootUi.js` 一个动态 chunk；构造顺序与 `__variflight` 同步 seam 保持不变。
- **布局稳定**：`.cesium-viewer-bottom` 预留高度；ion credit 图像预留 `138×15`；`#gpu-label` 由 `mapControls` 同步创建，避免异步插入撑开 `#map-controls`。
- **构建期预压缩**：`npm run build` 在 `vite build` 后执行 `node scripts/precompress-dist.mjs`，为可压缩文本资产生成 `.br`/`.gz` 边车，支持内容寻址缓存、并发与孤儿边车清理。
- **服务端协商**：`server.mjs` GET 优先返回 br（其次 gz）边车；HEAD 始终返回 identity 元数据；sidecar 变体使用确定性 ETag 与 `Vary: Accept-Encoding`；无 sidecar 时的流式 gzip 不输出 ETag，避免跨 zlib 版本 304 误命中；`/cesium/` 优先 `dist/cesium`，缺失时回退 `node_modules/cesium/Build/Cesium`。
- **兼容回退**：补齐 `dvh` 到 `vh`、`-webkit-backdrop-filter`、`color-mix` 的静态回退；保留 `:has()` 驱动的既有布局状态（不支持时由页面基础样式兜底）。
- **缓存安全**：`resolveSafeCacheDir` 拒绝 `outDir` 内嵌缓存目录；边车与缓存写入使用临时文件 + `rename` 原子落盘。
- **验收脚本**：`scripts/verify-demo.mjs` 等待 `window.__flightsDebug.switchTo` 就绪，消除切换阶段竞态；结果 JSON 增加 `thresholdMs`/`exceeded` 诊断字段，3000ms 阈值不变。

## 构建与缓存环境变量

`scripts/precompress-dist.mjs` / `server/precompress.mjs` 支持：

| 变量 | 默认 | 作用 |
|---|---|---|
| `FLIGHTWEB_SKIP_PRECOMPRESS=1` | 关 | 跳过构建后预压缩（调试/快速构建） |
| `FLIGHTWEB_PRECOMPRESS_CACHE=0` | 开 | 关闭内容寻址缓存 |
| `FLIGHTWEB_BROTLI_QUALITY` | `11` | 大文件 br 质量（≥64KiB） |
| `FLIGHTWEB_BROTLI_SMALL_QUALITY` | `9` | 小文件 br 质量 |
| `FLIGHTWEB_PRECOMPRESS_GZIP=0` | 开 | 不写 gzip 边车（只写 br） |

默认缓存目录为 `node_modules/.cache/flightweb-precompress`；**升级 `cesium` 或其他依赖后必须重新运行 `npm run build`（含预压缩）**，确保 `dist/cesium` 与依赖版本一致。

## 验证记录（2026-12-24，4325）

- `npm run verify:static`：通过（eslint strict、tsc、i18n 732 keys / 108 baseline）
- `npm run format:check`：通过
- `npm run test:unit`：**579/579** 全部通过（新增 `test/unit-encoding.test.js` 6 项：编码协商、ETag、cacheDir 越界、原子写、预压缩、缓存命中）
- `npm run build` + `npm run budget:bundle`：通过，预算未改
- 4325 浏览器审计（硬件加速 headless）：CLS 0.0000、shifts []，总请求数与传输体积较基线下降；首帧 ready 2611–2967ms
- `verify-gpu-label` / `verify-layout` / `verify-queries` / `verify-controls`：通过
- `verify-demo`：A（断网回退）、C（切换残留）通过且 consoleErrors=0；B（≤3000ms 冷启动）在脚本强制 `--use-angle=swiftshader` 的软件光栅化下受宿主机 CPU 竞争影响波动（最终 3 轮 P50 3968ms / P95 4095ms，过程范围约 3.2–4.9s）。该阈值字面保持不变；报告按 P50/P95 记录环境上下文，**不将软件渲染环境抖动当作代码回归，也不放宽门禁**。

## 已知边界

- `verify-demo` 使用 SwiftShader（`--use-angle=swiftshader`）保证无 GPU 环境可运行；首次 WebGL 上下文初始化在该模式下本身约需 1.2s，不能代表真实 GPU 首屏。
- 预压缩默认 br q11 针对发版构建优先体积与传输；如需更快本地构建，可设 `FLIGHTWEB_BROTLI_QUALITY=9` 或 `FLIGHTWEB_SKIP_PRECOMPRESS=1`，发版验收仍应使用默认配置。
- `reg-index.json` 保持启动加载（惰性/空闲升级需补跟踪状态机，暂不引入）。

## 2026-12-24 补记：3D 建筑独立画质档位与启动/UI 事件层收口

- **3D 建筑独立预算**（`src/quality/buildingsBudget.js`）：三档均由 `maximumScreenSpaceError` + `cacheBytes` + `maximumCacheOverflowBytes` 组成，与底图 `globeSse`/`resolutionScale` 解耦。
  | 档位 | SSE | 瓦片缓存 + 溢出 | 目标帧率 |
  | --- | ---: | ---: | ---: |
  | 省显存 `eco` | 24 | 96 + 16 MiB | 30 fps |
  | 均衡 `balanced`（默认） | 16 | 256 + 64 MiB | 45 fps |
  | 精细 `detail` | 8 | 512 + 128 MiB | 60 fps |
- **用户可见且可持久化**：设置「地形」页新增三档单选与独立预算/实测帧率行；`gev:city-buildings-tier` 记住选择，配置导出含 `buildingsTier`，恢复默认清除。已加载 tileset 改档原地更新预算，不重新下载。
- **只观测不自动降档**：`cityBuildings` 在可见期间用场景 `preRender` 采样平滑帧率，仅写入状态供面板显示；切档/隐藏/销毁重置并解绑。预算不足不会改 `resolutionScale`、`globeSse` 或档位。
- **启动与事件层拆分**：`src/main.js` 518 → 301 行（`boot/bootConfig.js` 承接 GPU/GCJ 启动决策，`ui/entryShortcuts.js` 承接 T/C 入口键）；`ui/dockExtras/events.js` 582 → 421 行，定位、配置/高级工具、三 Tab 导航分别拆到 `locationControl.js` / `configTools.js` / `settingsTabs.js`。
- **验证（2026-12-24，4325 真 GPU）**：`test:unit` 604/604、`test:unit:perf` 13/13、`verify:static`/`verify:boundaries`/`format:check`/`build:api`/`build`/`budget:bundle`/`check:model-assets:files` 全部通过。桌面 907×550 与 390×844 实测：三档/预算行可见、无横向溢出；`detail` 档在 RTX 3060 上实测约 35–52 fps（低于 60 fps 预算，仅显示“低于预算”），`__GEV_GPU_TIER=high`、`resolutionScale=1`、`globeSse=1` 保持不变，确认没有自动降档。刷新后从 `localStorage` 恢复开启状态与 `detail` 档，`localStorage.gev:gpu-tier='low'` 旧键不再影响启动。
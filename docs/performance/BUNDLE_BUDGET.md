# 构建产物体积预算（R26）

## 门禁

`tools/check-bundle-budget.mjs` 在 `npm run build` 之后扫描 `dist/assets/**/*.js`，对
每个 chunk 的原始体积与 gzip 体积、全部 JS 总量做硬预算；超限退出码 1。
脚本已接入 `npm run ci` 与 `.github/workflows/ci.yml` 的 `Bundle size budget` 步骤。

```powershell
npm run build
npm run budget:bundle
```

## 当前预算（2026-12-22 阶段 4 后最终基线）

| 指标 | 当前实测 | 预算上限 | 余量 |
|---|---:|---:|---:|
| 最大单 chunk（`flightsLayer`）raw | 545.1 KiB | 600 KiB | ~9% |
| 最大单 chunk（`flightsLayer`）gzip | 141.7 KiB | 170 KiB | ~17% |
| 全部 JS（95 文件）raw | 6,582.1 KiB | 8,192 KiB | ~20% |
| 全部 JS（95 文件）gzip | 1,597.4 KiB | 2,048 KiB | ~22% |

原定 `flightsLayer <500 KiB raw / <130 KiB gzip` 预期作废：该口径误将 `flightDetailCard`
（62.12 KiB raw / 18.89 KiB gzip）归入 `flightsLayer` chunk；阶段 2A 已将详情卡拆为独立动态
chunk，`createFlightsApp-*.js` 由 80.84 KiB 降至 23.10 KiB，`flightsLayer` 从未包含详情卡。
阶段 2B/3/4 为同 chunk 静态拆分，只改职责不降体积；当前基线已登记为阶段 0–4 最终值。

当前主要构成：

- `flightsLayer-*.js` 545.1 KiB raw / 141.7 KiB gzip：航班图层、机型规格与静态查表（含
  `liveryPalette`、`liveryManifest`、`aircraftLightAnchors`，三表合并 gzip 23.3 KiB）。
- `flightDetailCard-*.js` 62.12 KiB raw / 18.89 KiB gzip：详情卡独立动态 chunk，按需加载。
- `createFlightsApp-*.js` 23.10 KiB raw：应用入口与懒加载门面。
- 机场索引按 IATA 首字母拆成 26 个懒加载 chunk（`KA`、`EA`、`SA` 等，单块最大
  314.7 KiB），只在查询/缩放对应区域时加载，不计入首屏关键路径。
- `airportIndex-*.js` 267.6 KiB（gzip 106.7 KiB）：机场摘要索引，随机场查询加载。

## 重评阈值与状态约束

- 重评触发线：三张自动生成表合并 gzip > 45 KiB，或 `flightsLayer` raw > 580 KiB 时，
  重新立项评估生成器改造、分包或异步表加载方案；硬预算门禁保持不变。
- OpenSky 拆分保留 `openSkyPolicyState`（ttl/冷却/策略）与 `openSkySnapshotState`
  （cache/inFlight）双状态容器，调用方直接访问对象属性，禁止顶层解构。

## 调预算规则

1. 优先拆数据或改为按需加载，不直接抬上限。
2. 确需抬上限时，在同一次提交里改 `tools/check-bundle-budget.mjs` 的 `BUDGETS`，并在
   本文件记录原因、改动前后数值与日期。
3. 大文件拆分边界见 `docs/architecture/LARGE_FILE_DECOMPOSITION.md`；生成表
   （`liveryPalette.js` / `liveryManifest.js` / `aircraftLightAnchors.js`）禁止手改，
   必须从生成脚本改造。
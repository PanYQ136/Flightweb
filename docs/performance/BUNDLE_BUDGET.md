# 构建产物体积预算（R26）

## 门禁

`tools/check-bundle-budget.mjs` 在 `npm run build` 之后扫描 `dist/assets/**/*.js`，对
每个 chunk 的原始体积与 gzip 体积、全部 JS 总量做硬预算；超限退出码 1。
脚本已接入 `npm run ci` 与 `.github/workflows/ci.yml` 的 `Bundle size budget` 步骤。

```powershell
npm run build
npm run budget:bundle
```

## 当前预算（2026-12-22 基线）

| 指标 | 当前实测 | 预算上限 | 余量 |
|---|---:|---:|---:|
| 最大单 chunk（`flightsLayer`）raw | 544.5 KiB | 600 KiB | ~10% |
| 最大单 chunk（`flightsLayer`）gzip | 141.4 KiB | 170 KiB | ~17% |
| 全部 JS（94 文件）raw | 6,573.2 KiB | 8,192 KiB | ~20% |
| 全部 JS（94 文件）gzip | 1,592.0 KiB | 2,048 KiB | ~22% |

当前主要构成：

- `flightsLayer-*.js` 544.5 KiB：航班图层、机型规格与静态查表（含 `liveryPalette`、
  `liveryManifest`、`aircraftLightAnchors`）。
- 机场索引按 IATA 首字母拆成 26 个懒加载 chunk（`KA`、`EA`、`SA` 等，单块最大
  314.7 KiB），只在查询/缩放对应区域时加载，不计入首屏关键路径。
- `airportIndex-*.js` 267.5 KiB（gzip 106.7 KiB）：机场摘要索引，随机场查询加载。

## 调预算规则

1. 优先拆数据或改为按需加载，不直接抬上限。
2. 确需抬上限时，在同一次提交里改 `tools/check-bundle-budget.mjs` 的 `BUDGETS`，并在
   本文件记录原因、改动前后数值与日期。
3. 大文件拆分边界见 `docs/architecture/LARGE_FILE_DECOMPOSITION.md`；生成表
   （`liveryPalette.js` / `liveryManifest.js` / `aircraftLightAnchors.js`）禁止手改，
   必须从生成脚本改造。
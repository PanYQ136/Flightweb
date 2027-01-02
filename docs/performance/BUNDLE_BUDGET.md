# 构建产物体积预算（R26）

## 门禁

`tools/check-bundle-budget.mjs` 在 `npm run build` 之后扫描 `dist/assets/**/*.js`，对
每个 chunk 的原始体积与 gzip 体积、全部 JS 总量做硬预算；超限退出码 1。
脚本已接入 `npm run ci` 与 `.github/workflows/ci.yml` 的 `Bundle size budget` 步骤。

```powershell
npm run build
npm run budget:bundle
```

## 2027-01-02 更新：详情卡 3D 机模（three.js 懒加载 + chunk 拆分 + 涂装 GLB + FSLTL 姿态联动）

详情卡新增可折叠的「3D 机模」块，`src/three/flightCardModel/stage.js` 只在用户第一次打开该块时
`import('./viewer.js')`，`viewer.js` 静态引入 `three` + GLTFLoader/OrbitControls/RoomEnvironment
+ MeshoptDecoder。最初 three 全部并进单个 `viewer-*.js`（607,245 字节 / 593.0 KiB raw，距 600 KiB
上限仅 7 KiB）；随后在 `vite.config.js` 的 `build.rollupOptions.output.manualChunks` 里把
`node_modules/three/build/three.core.js` 拆为独立 `three-core-*.js`，`three.module.js` + addons
+ viewer 留在 `viewer-*.js` 动态块。之后详情卡接入航司涂装 GLB（旧涂装体系
`/models/liveries/<family>/<airline>.glb`，gltfpack 压缩，必需 `EXT_meshopt_compression` +
`EXT_texture_webp`），`viewer.js` 加 `MeshoptDecoder`（+~22 kB raw）；涂装 404/解析失败由
`stage.show` 自动回退同家族底模 `baseUrl`。最后接入 FSLTL 近景姿态联动：`stage.show` 通过
动态 `import('./fsltlSpec.js')`（1.15 kB，复用已在主包的 `nearAssets.js`）解析官方底模 +
`*.poses.json` + 航司图集（`textureUrl`），候选顺序 FSLTL → 旧涂装 → 底模；`poses.js` 为纯函数。
`SKIP_PUBLIC=1 npx vite build` 实测（85 个 JS 文件）：

| 指标 | 拆分前 | 拆分后（接涂装前） | 拆分 + 涂装 | 拆分 + 涂装 + FSLTL | 预算上限 | 余量（最终） |
|---|---:|---:|---:|---:|---:|---:|
| 最大单 chunk raw（`flightsLayer`） | 593.0 KiB (`viewer`) | 529.9 KiB | 529.9 KiB | 530.0 KiB | 600 KiB | ~70.0 KiB（~11.7%） |
| 最大单 chunk gzip（同上） | 152.2 KiB | 137.3 KiB | 137.3 KiB | 137.3 KiB | 170 KiB | 32.7 KiB（~19.2%） |
| three 懒加载块 raw（`viewer` + `three-core`） | 593.0 KiB | 393.9 + 202.8 KiB | 415.5 + 202.8 KiB | 416.1 + 202.8 KiB | 单块 600 KiB | — |
| 全部 JS raw | 7,304.4 KiB（83 文件） | 7,308.2 KiB（84） | 7,330.1 KiB（84） | 7,336.5 KiB（85） | 8,192 KiB | ~10.4% |
| 全部 JS gzip | 1,787.8 KiB（83） | 1,790.1 KiB（84） | 1,796.3 KiB（84） | 1,798.6 KiB（85） | 2,048 KiB | ~12.2% |

- `flightDetailCard-*.js` 为 69.64 kB raw / 21.58 kB gzip（含 stage 的 FSLTL 候选编排与姿态
  状态机；详情卡主 chunk 不含 three；`liveryRegistry` 原本已随 `flightDetailModel` 在主 chunk 内）；
  首屏无任何 three chunk 请求（仅业务自带 `viewer-*.js` 32.8 kB）；打开「3D 机模」块后新增
  `viewer-Ch4WOXRp.js`（426,101 字节，含 MeshoptDecoder）、`three-core-BvpN2N93.js`
  （207,675 字节）与 `fsltlSpec-*.js`（1,149 字节）各 1 个，three 两块合计 633,776 字节。
- 回归脚本：`node scripts/verify-flight-card-model-ui.mjs`（需先构建并启动 `server.mjs`），
  断言为「开块前无 `three-core-*.js` 且 `viewer-*.js` <100KB；开块后新增
  `viewer-*.js`(>300KB) + `three-core-*.js`(>150KB) 各 1 个且合计 >500KB」；FSLTL 断言：
  CCA/A320 → `/models/fsltl/official/A320.glb`（+ a320 姿态表 + a320_CCA.webp）、
  CES/B738 → `/models/fsltl/official/B738.glb`、CSN/A320 → 官方 A320；
  同一架飞机改投进近（300 m）→ `gear=1, flaps=0.3`、地面 → `gear=1, flaps=0.6`，且不重载模型。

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
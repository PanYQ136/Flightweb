# 大文件拆分记录（R-4 / R26 更新）

更新时间：2026-12-23

## 代码精简阶段基线（2026-12-22 冻结）

### 三张自动生成表评估结论

`liveryPalette.js`（5,936 行，121.1 KiB raw / 8.7 KiB gzip）、`liveryManifest.js`（当前与父提交 `3961579` 均为 4,364 行；2026-12-22 旧记录为 4,756 行，51.7 KiB / 5.4 KiB）、`aircraftLightAnchors.js`（3,672 行，79.1 KiB / 9.2 KiB）合计 gzip 23.3 KiB。三表当前同步导出、随 `flightsLayer` 加载；实测 gzip 合计仅 23.3 KiB，拆成异步/JSON 会改变取色、灯光与涂装查表的同步契约，收益远小于风险。**已评估保留，不做手拆、不 JSON 化、不懒加载。**

重评硬阈值：三表合并 gzip 超过 **45 KiB**，或 `flightsLayer` raw 逼近 **580 KiB** 时，启动生成器改造评估并记录本文件。

阶段 4 后实测（2026-12-22，最终基线）：`flightsLayer-*.js` 545.1 KiB raw / 141.7 KiB gzip；全部 JS 95 文件 6,582.1 KiB raw / 1,597.4 KiB gzip。原定 `<500 KiB / <130 KiB` 目标作废：该指标误将 `flightDetailCard`（62.12 KiB raw / 18.89 KiB gzip）归入 `flightsLayer` chunk；阶段 2A 已将详情卡拆为独立动态 chunk，`createFlightsApp-*.js` 从 80.84 KiB 降至 23.10 KiB，`flightsLayer` 从未包含详情卡。阶段 2B/3/4 为同 chunk 静态拆分，只改职责不承诺降体积，+0.6 KiB 属模块入口与组合校验胶水代码。

### 阶段 0–4 完成标准（DoD，2026-12-22）

1. 架构解耦达标：`flightDetailCard` 已从 `createFlightsApp` 独立为动态 chunk（62.12 KiB raw / 18.89 KiB gzip，`createFlightsApp` 降至 23.10 KiB）；`queriesMethods` 与 `opensky.js` 已按职责完成静态拆分。
2. 体积与预算达标：`flightsLayer` 实测基线为 545.1 KiB raw / 141.7 KiB gzip（原 `<500/130` 预期因归属误判作废）；全部 JS 95 文件 6,582.1 KiB raw / 1,597.4 KiB gzip。硬预算门禁（单 chunk 600/170、总量 8192/2048）全部 PASS。
3. 质量门禁达标：全部单元测试（基线随分支更新；2026-12-22 记录为 555/555，P0 仅在 `unit-module-boundaries.test.js` 新增 3 个 `test()`，增量以提交 diff 为准）、性能单测、构建、边界检查通过；三张自动生成表维持同步导出（合并 gzip 23.3 KiB）。
4. 后续重评条件：仅当三张自动生成表合并 gzip > 45 KiB 或 `flightsLayer` raw > 580 KiB 时，重新立项评估分包或异步表加载方案。`aircraftPose.js` 已在 2026-12-23 P0 落地拆分（`aircraftPoseBuiltin.js` / `aircraftPoseRebase.js` / `aircraftPoseSpinners.js` / `aircraftPoseDiagnostics.js`）；仅 `airportDetail.js` 维持可选、暂不启动。
5. OpenSky 状态约束：保留 `openSkyPolicyState`（ttl/冷却/策略）与 `openSkySnapshotState`（cache/inFlight）双状态容器；调用方直接访问对象属性，不做顶层解构，避免 ESM 实时绑定丢失和引用快照过期。

### 首屏大文件与体积基线

| 对象                                   |                 基线（2026-12-22） | 备注                                                                           |
| -------------------------------------- | ---------------------------------: | ------------------------------------------------------------------------------ |
| `flightsLayer-*.js`                    |     545.1 KiB raw / 141.7 KiB gzip | 硬预算 600 KiB / 170 KiB；阶段 4 后最终基线；原 `<500/<130` 已作废（归属误判） |
| 全部 JS（95 文件）                     | 6,582.1 KiB raw / 1,597.4 KiB gzip | 硬预算 8,192 KiB / 2,048 KiB                                                   |
| `createFlightsApp-*.js`                |                      23.10 KiB raw | 阶段 2A 懒加载详情卡后从 80.84 KiB 降至 23.10 KiB                              |
| `flightDetailCard-*.js`                |     62.12 KiB raw / 18.89 KiB gzip | 阶段 2A 独立动态 chunk（不在 `flightsLayer` 中）                               |
| `src/styles/04-settings-panels.css`    |                1,489 行 / 32.4 KiB | 04a–04d 拆分对象                                                               |
| `src/ui/flightDetailCard.js`           |                             631 行 | 2A 懒加载门面 + 2B Sources（438 行）/ Panels（225 行）拆分                     |
| `src/layers/flights/queriesMethods.js` |                              84 行 | 阶段 3 拆 Params（113 行）/ Tracking（559 行）/ Read（499 行）                 |

`src/app/createFlightsApp.js` 当前静态依赖链（阶段 0 快照）：

- `createFlightsApp.js → ui/flightDetailCard.js`
- `flightDetailCard.js → flightDetailCardContent.js` / `flightDetailModel.js` / `trackProfile.js` / `flightDetailHistory.js` / `flightDetailFormatters.js` / `flightDetailWeather.js` / `flightDetailCardLightbox.js` / `flightDetailCardSheet.js` / `flightDetailCardPaint.js` / `flightRotationFormat.js`
- 阶段 2A 后改为：`createFlightsApp.js → app/lazyFlightDetailCard.js → (dynamic import) ui/flightDetailCard.js`，详情卡独立 chunk `flight-detail-card-*.js`。

`src/styles.css` 当前 `@import` 顺序快照（阶段 1 必须保持等价层叠顺序）：

1. `01-base-status.css`
2. `02-detail-card.css`
3. `03-lightbox-tools.css`
4. `04-settings-panels.css` → 拆为 `04a-settings-panels.css`、`04b-airport-card.css`、`04c-airport-fullscreen.css`、`04d-layer-search.css`，按 04a→04b→04c→04d 原顺序导入
5. `05-overlays.css`
6. `06-workbench-replay.css`
7. `07-settings-mobile.css`（保持最后导入）

### 固定执行顺序

阶段 0 文档冻结 → 阶段 1 CSS 拆分 → 阶段 2A 详情卡懒加载门面 → 阶段 2B 详情卡内拆 Sources/Panels → 阶段 3 queriesMethods 拆分 → 阶段 4 OpenSky 拆分 → P0（`aircraftPose.js` / `tracking.js` / `layerState.js` 已落地）→ 阶段 5 可选评估（`airportDetail.js` 暂不硬拆）。

## 2026-12-23 三刀落地（P0）

按 Gemini 拆分方案完成 P0 三刀，全部先补模块边界单测再落盘：

| 原文件                               | 新模块                                                                                                                            | 行数变化         |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `src/layers/flights/aircraftPose.js` | `aircraftPoseBuiltin.js`(160) / `aircraftPoseRebase.js`(235) / `aircraftPoseSpinners.js`(126) / `aircraftPoseDiagnostics.js`(213) | 1,156 → 入口 546 |
| `src/layers/flights/tracking.js`     | `trackingCockpit.js`(84) / `trackingLabels.js`(161) / `trackingInput.js`(137，含恢复的 sibling-layer 注释)                        | 1,008 → 入口 459 |
| `src/state/layerState.js`            | `layerStateOptionSpecs.js`(442) / `layerStateTokenLedger.js`(151)                                                                 | 1,024 → 入口 447 |

验证（2026-12-23）：`npm run ci` 通过（unit 565/565 PASS、perf 13/13 PASS；`flightsLayer-CZlWxNxl.js` 550.2 KiB raw / 142.8 KiB gzip，总 JS 95 文件 6,583.1 KiB raw / 1,595.0 KiB gzip）；`npm run ci:assets` 通过；`npm run verify:trail-scrub` 32/32 PASS（补了 demo 轨迹 1 s 冷启动窗口等待，避免把启动时序误判为航迹回归）；`docs/architecture/LARGE_FILE_DECOMPOSITION.md` 同步更新。

### 2026-12-23 P0 后实测

`flightsLayer-*.js` 550.2 KiB raw / 142.8 KiB gzip（硬预算 600/170）；全部 JS 95 文件 6,583.1 KiB raw / 1,595.0 KiB gzip（硬预算 8192/2048）。体积较 2026-12-22 基线增加约 5.1 KiB raw / 1.1 KiB gzip（逐模块来源待复核），仍在预算内。

## 已落地

| 原文件                                 | 抽出的模块                                                                                                 | 职责                                                                                        |                                                                                                    行数变化 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------: |
| `src/ui/flightDetailCard.js`           | `flightDetailHistory.js`                                                                                   | 收藏/分享 localStorage、损坏降级、12 条上限                                                 |                           2,046 → 1,971 → 1,172（后续 2B 降至现 631 行；`flightDetailCardPaint.js` 930 行） |
| `src/ui/flightDetailCard.js`           | `flightDetailFormatters.js`                                                                                | 时钟、相对时间、航线标签、历史条目（纯函数）                                                |                                                                                                        同上 |
| `src/ui/flightDetailCard.js`           | `flightDetailWeather.js`                                                                                   | METAR/TAF/当前天气请求、按当前机场丢弃过期响应                                              |                                                                                                        同上 |
| `src/styles/04-settings-panels.css`    | `04a-settings-panels.css` / `04b-airport-card.css` / `04c-airport-fullscreen.css` / `04d-layer-search.css` | 设置/机场/搜索样式按原层叠顺序拆分                                                          |                                                                               1,489 → 四文件按 04a→04d 导入 |
| `src/ui/flightDetailCard.js`           | `app/lazyFlightDetailCard.js`                                                                              | 阶段 2A 懒加载门面 + verify preload                                                         | 独立 `flightDetailCard-*.js` chunk（62.12 KiB raw / 18.89 gzip）；`createFlightsApp-*.js` 80.84 → 23.10 KiB |
| `src/ui/flightDetailCard.js`           | `flightDetailCardSources.js` / `flightDetailCardPanels.js`                                                 | 阶段 2B 数据源/请求与绘制面板单向拆分                                                       |                                                                                              1,172 → 631 行 |
| `src/layers/flights/queries.js`        | `queriesInventory.js` / `queriesMethods.js`                                                                | 只读验证面 / 查询方法入口                                                                   |                                                                        1,177 → 原 `queriesMethods.js` 1,130 |
| `src/layers/flights/queriesMethods.js` | `queriesParams.js` / `queriesTracking.js` / `queriesRead.js`                                               | 阶段 3 参数、跟踪/模型诊断、只读查询三向拆分；入口组合并做重名/保留键校验                   |                                                                    1,130 → 入口 84 行（113 + 559 + 499 行） |
| `src/layers/flights/motion.js`         | 运动学辅助模块（拆出后职责收敛）                                                                           | 外推/预测状态机                                                                             |                                                                                                 1,153 → 908 |
| `server/providers/aircraft/opensky.js` | `openskyAuth.js` / `openskyPolicy.js` / `openskySnapshotState.js` / `openskySnapshotRefresh.js`            | 阶段 4 拆凭证与 OAuth、额度/冷却策略、缓存/单飞状态、快照抓取与刷新；入口保留路由与公共导出 |                                                                                         1,069 → 入口 530 行 |
| `src/data/weatherAirports.js`          | 动态 `import()` in `src/ui/weatherSuite.js`                                                                | 机场天气查表按需加载                                                                        |                                                                                   1,807（已移出首屏静态图） |

`test/unit-module-boundaries.test.js` 边界断言覆盖：新模块不得反向 import 控制器、不得读 `document`、三张自动生成表受控、详情卡懒加载门面、queries 三子模块单向且无 `this`、OpenSky 四模块单向且公共导出门面完整，以及 2026-12-23 新增的 aircraftPose / tracking / layerState 三组单向与私有状态隔离断言；`test/unit-detail-history.test.js` 覆盖收藏/分享去重、上限、损坏 JSON、存储拒绝。

## 仍高于 1,000 行（2026-12-23 实测）

| 文件                                         | 当前行数 | 类型         | 建议下一刀                                                                                                                    |
| -------------------------------------------- | -------: | ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `src/layers/flights/assets/liveryPalette.js` |    5,939 | 自动生成查表 | 不手拆；由 `tools/build-livery-palette-full.mjs` 改为生成 JSON/按航司分组懒加载（需同步改 `modelSpec.js` 的同步调用或预加载） |
| `src/domain/liveryManifest.js`               |    4,364 | 自动生成查表 | 不手拆；生成器改为输出 JSON + 按家族懒加载，`farAssets.js`/`liveryRegistry.js` 改异步或构建期内联                             |
| `src/layers/flights/aircraftLightAnchors.js` |    3,680 | 自动生成查表 | 不手拆；由灯光审计脚本生成 JSON，按家族按需加载；当前随 `flightsLayer` 加载，已受体积预算门禁约束                             |
| `src/data/weatherAirports.js`                |    1,807 | 自动生成查表 | 已动态 import；保持按需加载即可                                                                                               |
| `src/ui/airportDetail.js`                    |    1,099 | 交互 UI      | 阶段 5 可选：先补 DOM 边界测试再拆渲染/请求（暂缓）                                                                           |

## 2026-12-24 入口与设置事件层收口

| 原文件                                | 新模块                                                                                     | 行数变化                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `src/main.js`                         | `src/boot/bootConfig.js` / `src/ui/entryShortcuts.js`                                      | 518 → 301                                          |
| `src/ui/dockExtras/events.js`         | `src/ui/dockExtras/locationControl.js`(64) / `configTools.js`(186) / `settingsTabs.js`(72) | 582 → 421                                          |
| `src/adapter/cesium/cityBuildings.js` | `src/quality/buildingsBudget.js`(99)                                                       | 3D 建筑独立三档画质/帧率显存预算，不随底图自动降档 |

验证（2026-12-24）：`test:unit` 604/604 PASS，`test:unit:perf` 13/13 PASS；新增 `test/unit-boot-settings-integration.test.js` 覆盖启动档位/旧 `gev:gpu-tier` 忽略、GCJ 持久化、建筑开关/档位从存储恢复到控制器、画质保存加载与面板预算行渲染。完整细节见 `docs/performance/WEB_OPTIMIZATION_20261224.md`。

## 治理约定（R26）

- 自动生成查表（preceded by “自动生成/生成脚本”注释）**禁止手改**，改造必须回到生成脚本。
- 新增/扩大静态依赖前先看 `docs/performance/BUNDLE_BUDGET.md`；`npm run budget:bundle` 是硬门禁。
- 拆分顺序：交互 UI/服务端/CSS 优先（本轮按 CSS → 详情卡 → 查询层 → OpenSky 执行）；三张自动生成表仅在重评阈值触发时再改生成器（异步/分组加载）；每刀先补边界测试，禁止一次性大重构。

## 2026-12-25 新增千行代码复核与拆分

- `src/ui/weatherSuite.js` 在天气台图层面板扩展后涨至 1,866 行，超过 1,000 行阈值，已按职责拆为四个单向模块：
  - `weatherSuiteModel.js`（272 行，纯常量、解析与格式化，无 DOM 全局访问）；
  - `weatherSuiteBriefing.js`（445 行，灾害/图层简报 DOM 构建器）；
  - `weatherSuiteOps.js`（485 行，机场索引、天气/风场/台风/航路抓取与绘制）；
  - `weatherSuite.js`（693 行，面板装配、状态、事件与 dispose 门面，保留既有导出）。
- 新增 `test/unit-module-boundaries.test.js` 断言：门面与三子模块单向、子模块互不反向依赖、纯模型无 `document/window` 全局、测试依赖的 4 个纯函数仍由门面导出。
- `server/providers/cctv/generated/osirisCctv.mjs`（12,170 行 / 937,134 字节）是 `scripts/build-cctv-bundle.mjs` 从上游 OSIRIS CCTV 路由与约 200 个机构适配器打包出的自动生成产物，按治理约定不手改；其体积来自上游 `catalogue` 路由对适配器的静态 import，若需拆分必须回到上游适配器做按需加载改造，不在本仓库手拆生成文件。
- 清理：删除零引用旧模块 `src/ui/historyPanel.js`、`src/ui/dockExtras/locationControl.js`，及其专属 CSS（`#flight-status .hist-*`）与 4 个 i18n 死键（`History track` / `{n} points` / `GCJ align` / `{n} h`），并移除仅由旧定位控件使用的 `Locating…` 键；清理 `_logs` 旧日志/探针/截图与 `.gev-cache` 可再生缓存，保留当前启动器 `current-port.txt` / `open-flightweb-launch.log`。
- 2026-12-25 复验结果：`verify:static`（eslint/tsc/i18n 814 keys）、`verify:boundaries`（1037 tracked files / restricted 0）、`format:check` 全部 PASS；`test:unit` 705/705 PASS；`build:api`、`build`、`budget:bundle`（82 JS / 6662.9 KiB raw / 1619.1 KiB gzip）PASS；重启 4325 后用 Ego 在 1440×900 实测天气台：16 个图层、5 个分组正常渲染，开启地震后灾害简报 1 块且活跃计数/角标更新，关闭图层与面板恢复干净，console/page error 均为 0。

## 2026-12-26 千行手写模块清零

本轮把仍高于 1,000 行的两个手写运行模块拆到千行以下，入口保留原导出与行为：

| 原文件                | 新模块                                                                                                                                                                                                                                                                                                                                                                            | 行数变化                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `src/ui/airportDetail.js` | `airportDetailData.js`（236 行，纯响应归一与视图模型）/ `airportDetailHtml.js`（237 行，纯字符串模板与转义）/ `airportPhotoGallery.js`（100 行，照片画廊滑动/拖拽/键盘交互，返回清理函数）                                                                                                                                                                                  | 1,099 → 入口 582 行；原命名导出由门面完整 re-export                                                                 |
| `src/ui/commandDock.js`   | `commandDockSearchResults.js`（111 行，空态与结果行 DOM 工厂）/ `commandDockSearchModel.js`（70 行，收藏序列化、快照回填、筛选与相机距离）                                                                                                                                                                                                                                       | 1,067 → 入口 964 行；控制器保留面板状态、渲染分支与事件接线                                                                 |

- `test/unit-module-boundaries.test.js` 新增两组边界断言：机场详情门面与数据/HTML/画廊单向、三子模块无 `document/window` 全局且互不反向依赖；底栏搜索的结果渲染与模型模块单向、无 DOM 全局，控制器不再内联结果行 DOM 或模型细节。
- 卫生清理：`_logs` 764 个松散旧日志/探针（22.08 MB）、`_audit` 85 个旧审计探针/截图/日志（1.97 MB）、`05-临时/server.out.log`、`.gev-cache` 已直接删除，未进回收站；保留 `01-运行核心/flight-web/_logs` 启动器文件与 `D:\FlightWeb\_logs\a388-relift` 报告目录（`verify:a388` 读取）。
- 拆分后仍高于 1,000 行的只剩自动生成查表（`osirisCctv.mjs` 12,335、`liveryPalette.js` 5,939、`liveryManifest.js` 4,364、`aircraftLightAnchors.js` 3,680、`fsltlTextures.json` 2,819、`weatherAirports.js` 1,807）和 3 个测试文件（`unit-view-perf.test.js` 2,866、`unit.test.js` 1,576、`unit-ui-state.test.js` 1,008）；按治理约定不手拆生成文件。

## 2026-12-29 测试与工具千行收口

`src/`、`server/` 手写模块已全部 <1,000 行后，本轮把剩余 4 个手写 ≥1,000 行文件（3 个测试文件 + asset-opt 工具）全部拆到千行以下，用例数、导出面与行为不变：

| 原文件 | 新模块 | 行数变化 |
| --- | --- | --- |
| `test/unit-view-perf.test.js` | `test/helpers/view-perf-reference-label-helpers.mjs`（800 行，legacy labelArbiter 分配/放置辅助）/ `test/helpers/view-perf-reference-label-arbiter.mjs`（562 行，legacy `LabelArbiter` 类）/ `test/helpers/view-perf-reference-focus.mjs`（633 行，legacy focusDeemphasis） | 2,866 → 测试 931 行（13/13 用例不变）；两段参考实现原样迁出（仅去块缩进），`ReferenceLabelArbiter` / `referenceAllocateLayerQuotas` / `referenceNormalizeAllocationStrategy` / `refFocus` 由 helper 导出 |
| `test/unit.test.js` | `test/unit-attitude-fleet.test.js`（705 行：demo 航迹历史、姿态平滑/限幅、演示机动与极端场景、机队模型逐帧插值、航迹末段切向、灯光族/轴向） | 1,576 → 核心 877 行 + 姿态/机队 705 行（34 + 22 = 56 用例不变） |
| `test/unit-ui-state.test.js` | `test/unit-dock-tab-motion.test.js`（329 行：底栏 mini↔展开状态机、`measureDockTabLabel`、command dock CSS 契约） | 1,008 → 693 行 + 329 行（24 + 6 = 30 用例不变） |
| `tools/asset-opt/_common.mjs` | `tools/asset-opt/_glb-diff.mjs`（582 行：`stableJson` / `snapshotGlbJson` / `diffGlbSnapshots` / `diffGlbSemanticJson` 与内部辅助） | 1,300 → 732 行；`_common.mjs` 原样 `export { … } from './_glb-diff.mjs'` 再导出，35 个导出名不变，7 个 `tools/asset-opt/0*.mjs` 调用方零改动 |

- `package.json` 的 `test:unit` 枚举加入 `test/unit-attitude-fleet.test.js`、`test/unit-dock-tab-motion.test.js`；`test:unit:perf` 仍只跑 `test/unit-view-perf.test.js`。
- `test/unit-module-boundaries.test.js` 新增 4 组边界断言：view-perf helper 单向且参考实现只在 helper；unit.test / unit-ui-state 拆分互不反向依赖并已进 `test:unit` 清单；asset-opt `_common` 对 `_glb-diff` 单向 re-export 且导出面完整。
- 本轮后 ≥1,000 行的只剩自动生成查表/数据：`osirisCctv.mjs` 12,335、`liveryPalette.js` 5,939、`liveryManifest.js` 4,364、`aircraftLightAnchors.js` 3,680、`weatherAirports.js` 1,807、`fsltlTextures.json` 2,822；按治理约定不手拆。手写源码/测试/工具已无 ≥1,000 行文件；运行时手写最大仍是 `src/styles/03-lightbox-tools.css` 997 行、`src/ui/commandDock.js` 964 行。
- 2026-12-29 复验：`npm run ci` 全绿（`CI_EXIT=0`，16:03:33–16:13:04；`verify:static`：eslint `--max-warnings 0` + tsc + i18n 838 keys；`verify:boundaries` 1037 tracked / 受限 0；`format:check` PASS；`test:unit` 739/739；`test:unit:perf` 13/13；`check:model-assets:files`、`build:api`、`build`（precompress 245 files）、`budget:bundle` PASS：单 chunk `flightsLayer--P1aUqBP.js` 530.2 raw / 137.3 gzip KiB，总 JS 82 文件 6708.6 raw / 1634.4 gzip KiB）；日志 `D:\FlightWeb\_logs\ci-code-split-20261229.log`。本轮只改测试/工具/文档与 `package.json`，无 `src/`、`server/` 运行时代码改动，未重跑 Ego 截图。

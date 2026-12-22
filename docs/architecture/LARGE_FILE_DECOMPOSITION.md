# 大文件拆分记录（R-4 / R26 更新）

更新时间：2026-12-22

## 代码精简阶段基线（2026-12-22 冻结）

### 三张自动生成表评估结论

`liveryPalette.js`（5,936 行，121.1 KiB raw / 8.7 KiB gzip）、`liveryManifest.js`（4,756 行，51.7 KiB / 5.4 KiB）、`aircraftLightAnchors.js`（3,672 行，79.1 KiB / 9.2 KiB）合计 gzip 23.3 KiB。三表当前同步导出、随 `flightsLayer` 加载；实测 gzip 合计仅 23.3 KiB，拆成异步/JSON 会改变取色、灯光与涂装查表的同步契约，收益远小于风险。**已评估保留，不做手拆、不 JSON 化、不懒加载。**

重评硬阈值：三表合并 gzip 超过 **45 KiB**，或 `flightsLayer` raw 逼近 **580 KiB** 时，启动生成器改造评估并记录本文件。

阶段 3 后实测（2026-12-22）：`flightsLayer-*.js` 545.1 KiB raw / 141.7 KiB gzip（拆成同 chunk 静态模块不改变打包体积，仍受硬预算约束）；全部 JS 95 文件 6,578.0 KiB raw / 1,593.8 KiB gzip。

### 首屏大文件与体积基线

| 对象                                   |                 基线（2026-12-22） | 备注                                                       |
| -------------------------------------- | ---------------------------------: | ---------------------------------------------------------- |
| `flightsLayer-*.js`                    |     544.5 KiB raw / 141.4 KiB gzip | 硬预算 600 KiB / 170 KiB；首个目标压到 <500 KiB / <130 KiB |
| 全部 JS（94 文件）                     | 6,573.2 KiB raw / 1,592.0 KiB gzip | 硬预算 8,192 KiB / 2,048 KiB                               |
| `src/styles/04-settings-panels.css`    |                1,489 行 / 32.4 KiB | 04a–04d 拆分对象                                           |
| `src/ui/flightDetailCard.js`           |                           1,133 行 | 2A 懒加载门面 + 2B Sources/Panels 拆分                     |
| `src/layers/flights/queriesMethods.js` |                           1,130 行 | 阶段 3 拆 Params/Tracking/Read                             |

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

阶段 0 文档冻结 → 阶段 1 CSS 拆分 → 阶段 2A 详情卡懒加载门面 → 阶段 2B 详情卡内拆 Sources/Panels → 阶段 3 queriesMethods 拆分 → 阶段 4 OpenSky 拆分 → 阶段 5 可选评估（`aircraftPose.js` / `airportDetail.js` 暂不硬拆）。

## 已落地

| 原文件                                 | 抽出的模块                                                                                                 | 职责                                                                                        |                                                                                                    行数变化 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------: |
| `src/ui/flightDetailCard.js`           | `flightDetailHistory.js`                                                                                   | 收藏/分享 localStorage、损坏降级、12 条上限                                                 |                                               2,046 → 1,971 → 现 1,133（`flightDetailCardPaint.js` 930 行） |
| `src/ui/flightDetailCard.js`           | `flightDetailFormatters.js`                                                                                | 时钟、相对时间、航线标签、历史条目（纯函数）                                                |                                                                                                        同上 |
| `src/ui/flightDetailCard.js`           | `flightDetailWeather.js`                                                                                   | METAR/TAF/当前天气请求、按当前机场丢弃过期响应                                              |                                                                                                        同上 |
| `src/styles/04-settings-panels.css`    | `04a-settings-panels.css` / `04b-airport-card.css` / `04c-airport-fullscreen.css` / `04d-layer-search.css` | 设置/机场/搜索样式按原层叠顺序拆分                                                          |                                                                               1,489 → 四文件按 04a→04d 导入 |
| `src/ui/flightDetailCard.js`           | `app/lazyFlightDetailCard.js`                                                                              | 阶段 2A 懒加载门面 + verify preload                                                         | 独立 `flightDetailCard-*.js` chunk（62.12 KiB raw / 18.89 gzip）；`createFlightsApp-*.js` 80.84 → 23.10 KiB |
| `src/ui/flightDetailCard.js`           | `flightDetailCardSources.js` / `flightDetailCardPanels.js`                                                 | 阶段 2B 数据源/请求与绘制面板单向拆分                                                       |                                                                                              1,172 → 632 行 |
| `src/layers/flights/queries.js`        | `queriesInventory.js` / `queriesMethods.js`                                                                | 只读验证面 / 查询方法入口                                                                   |                                                                        1,177 → 原 `queriesMethods.js` 1,130 |
| `src/layers/flights/queriesMethods.js` | `queriesParams.js` / `queriesTracking.js` / `queriesRead.js`                                               | 阶段 3 参数、跟踪/模型诊断、只读查询三向拆分；入口组合并做重名/保留键校验                   |                                                                    1,130 → 入口 84 行（113 + 559 + 499 行） |
| `src/layers/flights/motion.js`         | 运动学辅助模块（拆出后职责收敛）                                                                           | 外推/预测状态机                                                                             |                                                                                                 1,153 → 908 |
| `server/providers/aircraft/opensky.js` | `openskyAuth.js` / `openskyPolicy.js` / `openskySnapshotState.js` / `openskySnapshotRefresh.js`            | 阶段 4 拆凭证与 OAuth、额度/冷却策略、缓存/单飞状态、快照抓取与刷新；入口保留路由与公共导出 |                                                                                       1,042 → 入口约 480 行 |
| `src/data/weatherAirports.js`          | 动态 `import()` in `src/ui/weatherSuite.js`                                                                | 机场天气查表按需加载                                                                        |                                                                                   1,807（已移出首屏静态图） |

`test/unit-module-boundaries.test.js` 边界断言覆盖：新模块不得反向 import 控制器、不得读 `document`、三张自动生成表受控、详情卡懒加载门面、queries 三子模块单向且无 `this`、OpenSky 四模块单向且公共导出门面完整；`test/unit-detail-history.test.js` 覆盖收藏/分享去重、上限、损坏 JSON、存储拒绝。

## 仍高于 1,000 行（2026-12-22 实测）

| 文件                                         | 当前行数 | 类型         | 建议下一刀                                                                                                                    |
| -------------------------------------------- | -------: | ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `src/layers/flights/assets/liveryPalette.js` |    5,936 | 自动生成查表 | 不手拆；由 `tools/build-livery-palette-full.mjs` 改为生成 JSON/按航司分组懒加载（需同步改 `modelSpec.js` 的同步调用或预加载） |
| `src/domain/liveryManifest.js`               |    4,756 | 自动生成查表 | 不手拆；生成器改为输出 JSON + 按家族懒加载，`farAssets.js`/`liveryRegistry.js` 改异步或构建期内联                             |
| `src/layers/flights/aircraftLightAnchors.js` |    3,672 | 自动生成查表 | 不手拆；由灯光审计脚本生成 JSON，按家族按需加载；当前随 `flightsLayer` 加载，已受体积预算门禁约束                             |
| `src/data/weatherAirports.js`                |    1,807 | 自动生成查表 | 已动态 import；保持按需加载即可                                                                                               |
| `src/layers/flights/aircraftPose.js`         |    1,131 | 姿态         | 先补姿态单测，再按读取/滤波/驱动分组                                                                                          |
| `server/providers/aircraft/opensky.js`       |    1,042 | 服务端代理   | 拆分入口路由与刷新/缓存策略（`openSkySnapshotRefresh.js`），保留现单测                                                        |
| `src/ui/airportDetail.js`                    |    1,034 | 交互 UI      | 先补 DOM 边界测试再拆渲染/请求                                                                                                |

## 治理约定（R26）

- 自动生成查表（preceded by “自动生成/生成脚本”注释）**禁止手改**，改造必须回到生成脚本。
- 新增/扩大静态依赖前先看 `docs/performance/BUNDLE_BUDGET.md`；`npm run budget:bundle` 是硬门禁。
- 拆分顺序：先自动生成表（改生成器 + 懒加载）→ CSS → 交互 UI/服务端；每刀先补边界测试，禁止一次性大重构。

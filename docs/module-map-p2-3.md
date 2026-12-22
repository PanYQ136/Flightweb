# P2-3 目录重构：模块映射与分阶段方案

> 2026-11-24 · 依据《实时航班-网页项目代码与界面优化评审-20261124.md》P2-3
> 状态：**阶段 0 映射 + 阶段 1/2 的物理搬迁已执行**（49 个模块移出 `src/data/`，全仓 import 已重写）；**R26（2026-12-22）补齐阶段 3 收口**：`flights` 单例改为 `src/app/flightsLayer.js` 显式装配，`groundFloor` 合并为 `createGroundFloor` 工厂 + `src/geo/groundFloor.js` 薄门面。

## 〇、执行结果（2026-11-24 晚）

| 目标目录            | 已迁入                                                                                                                                                                                                                            | 数量 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `src/domain/`       | aircraftClass / aircraftType / aircraftMeta / aircraftEmergency / airlineRegistry / airportNamesZh / routePlausible / militaryRegistry / liveryManifest / tr3bRegistry                                                            | 10   |
| `src/geo/`          | approxDistance / headingDegrees / coordFrame / geoid / groundFloor / groundSnap / meshFloorSampler / renderAltitude                                                                                                               | 8    |
| `src/render/`       | aircraftIcons / aircraftModelLighting / aircraftRecession / iconOrientation / modelEligibility / modelVisualAnchor / spriteOrder / trailRenderer / cockpitContactDot                                                              | 9    |
| `src/view/`         | labelArbiter / pickRegistry / scenePick / trackedCamera / trackedModelRegime / trackedReadout / trackingClickGesture / aircraftNearbyPolicy / detectionCohort / detectionDraw / detectionPolicy / focusDeemphasis / cockpitAirLod | 13   |
| `src/state/`        | contextStore / feedChain / idSwitches / inputOwnership / layerState / adsbLolFallback / terrainHeights / terrainHeightsProxy / surfaceServices                                                                                    | 9    |
| `src/data/`（保留） | clusterIcon / contactMatch / fireAnchors / flightDetailModel / flights / liveryRegistry / militaryFlights / motionModel / planePhoto / renderGpu                                                                                  | 10   |

- 未保留旧路径转发：一次性重写 130+ 条 import/export 说明符，迁移后 `verify:build` 成功、`test:unit` 113/113、`verify:static` 0 error。
- `tools/build-livery-manifest.mjs`、`scripts/verify-delivery*.mjs` 等运行时字符串路径已同步改到 `src/domain/liveryManifest.js`，避免工具把文件写回旧目录。
- `src/data/flights.js` 已移除；默认航班图层改由 `src/app/flightsLayer.js` 在应用层显式装配（注入 `defaultSurface`、source 工厂与军机注册表），`test/unit-module-boundaries.test.js` 已锁定该边界。
- `src/services/groundFloor.js` 是唯一实现（`createGroundFloor({ terrain, signal })` 显式依赖注入）；`src/geo/groundFloor.js` 只是绑定 `state/terrainHeights.js` 的默认单例薄门面，边界单测已锁定不得再复制实现。

## 一、迁移前事实

- `src/` 共 162 个 JS 文件，按 11 个一级目录组织：`adapter / app / compat / data / i18n / layers / maps / overlays / services / sources / ui`。
- `src/data/` 是 58 个文件的"大杂烩"：领域模型、几何、渲染策略、状态、第三方适配全混在一起，评审所指的职责漂移主要在这里。
- 其中 7 个模块直接 `import cesium`（如 `aircraftIcons`、`iconOrientation`、`aircraftRecession`、`trailRenderer`、`pickRegistry`），把纯数据层与渲染引擎绑死，单测必须走 Cesium stub。
- `src/data/flights.js` 是隐式单例依赖：多个模块直接 import 它的实例状态，迁移时不能只改路径，必须先收口注入。

## 二、目标分层（只定义归属，不改运行行为）

| 目标目录            | 职责                                           | 典型模块（现 `src/data/`）                                                                                                                                                                             |
| ------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/domain/`       | 机型/航司/机场/军机/涂装等静态领域数据与纯判定 | `aircraftClass`、`aircraftType`、`aircraftMeta`、`aircraftEmergency`、`airlineRegistry`、`airportNamesZh`、`routePlausible`、`militaryRegistry`、`liveryManifest`、`tr3bRegistry`                      |
| `src/geo/`          | 坐标、高程、距离、朝向等无渲染依赖的计算       | `approxDistance`、`coordFrame`、`geoid`、`headingDegrees`、`groundFloor`、`groundSnap`、`meshFloorSampler`、`renderAltitude`                                                                           |
| `src/render/`       | 与 Cesium 绑定的图标、精灵、轨迹、模型呈现策略 | `aircraftIcons`、`aircraftModelLighting`、`aircraftRecession`、`iconOrientation`、`modelEligibility`、`modelVisualAnchor`、`spriteOrder`、`trailRenderer`、`cockpitContactDot`                         |
| `src/view/`         | 视角、选中、聚焦、命中与标签仲裁               | `focusDeemphasis`、`labelArbiter`、`pickRegistry`、`scenePick`、`trackedCamera`、`trackedModelRegime`、`trackedReadout`、`trackingClickGesture`、`aircraftNearbyPolicy`、`detection*`、`cockpitAirLod` |
| `src/state/`        | 状态容器、请求链、输入归属、图层开关           | `contextStore`、`feedChain`、`idSwitches`、`inputOwnership`、`layerState`、`adsbLolFallback`、`terrainHeights`、`terrainHeightsProxy`、`surfaceServices`                                               |
| `src/data/`（保留） | 仅保留对外数据适配/单例装配                    | `flights`、`planePhoto`、`liveryRegistry`、`flightDetailModel`、`contactMatch`、`fireAnchors`、`renderGpu`                                                                                             |

## 三、实际执行方式（2026-11-24，已取代原分阶段计划）

1. **物理搬迁**：一次性 codemod 把 49 个模块移到 `domain/geo/render/view/state`，按旧路径 `src/data/` 解析、按新位置输出，避免同目录交叉引用漏改。
2. **import 重写**：全仓 130+ 条 import/export 说明符同步改到新路径；不保留旧路径转发（避免双路径长期漂移）。
3. **工具路径同步**：`tools/build-livery-manifest.mjs`、`scripts/verify-delivery*.mjs`、`scripts/probe-livery-coverage.mjs` 的字符串路径改到 `src/domain/liveryManifest.js`。
4. **验证**：`verify:build` 成功、`test:unit` 113/113、`verify:static` 0 error；执行后再次全量复跑。
5. **已补齐（R26）**：`src/data/flights.js` 旧单例已改为 `src/app/flightsLayer.js` 显式装配；`src/services/groundFloor.js` 与 `src/geo/groundFloor.js` 已合并为单一工厂 + 薄门面，并由 `test/unit-module-boundaries.test.js` 锁定。

## 四、约束与风险

- 迁移期**不重命名导出符号**，只改文件位置；避免调用方同时改两件事。
- 本轮未保留旧路径转发；新增模块必须按上表落位，禁止继续往 `src/data/` 平铺。
- 每个阶段结束必须：`npm run format:check`、`npm run test:unit`、`npm run verify:build` 通过；阶段 3 另加 `verify:ego`。
- 原 `src/data/flights.js` 单例已于 R26 完成收口：调用方从 `src/app/flightsLayer.js` 取默认实例，装配依赖显式传入；新增模块禁止在 `src/data/` 重新引入隐式单例。
- 别名（`@domain` 等）暂不引入：物理路径 + 现有相对 import 已通过三套解析器（Vite/Node test/脚本）验证。

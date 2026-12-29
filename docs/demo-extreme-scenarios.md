# 离线演示：极端飞行场景与动态航线模拟

## 目的

实时航班演示依赖实时数据，`?demo=...` 离线机队无法稳定遇到单发失效、火山灰、风切变复飞、爆炸性释压、极地失压、双发失效等极端情况。本模块用**合成航路 + 固定探针 + 可播放动态模拟器**覆盖这些场景，便于 UI/姿态/告警/轨迹的离线回归。

> 航路是合成的测试航路，只借用公开调查报告中的事件语义与阶段顺序，**不是真实航迹复刻**；不用于运行安全或训练。

## 公开素材与来源

| 用途                | 来源                                                                                                | 引入方式                                                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 机场 WGS-84 坐标    | OurAirports 公共领域数据集 <https://ourairports.com/data/>                                          | 下载 `airports.csv`（约 12.76 MB），按 IATA 抽取 16 个机场为 `extreme-airports.json`，再写入 `src/sources/demo/extremeAirports.js` |
| QF32 单发非包容失效 | ATSB AO-2010-089 <https://www.atsb.gov.au/publications/investigation_reports/2010/aair/ao-2010-089> | 事件语义/阶段顺序                                                                                                                  |
| AL243 爆炸性释压    | NTSB DCA88MA054 <https://www.ntsb.gov/investigations/Pages/DCA88MA054.aspx>                         | 事件语义/阶段顺序                                                                                                                  |
| UA1549 双发失效迫降 | NTSB DCA09MA026 <https://www.ntsb.gov/investigations/Pages/dca09ma026.aspx>                         | 事件语义/阶段顺序                                                                                                                  |
| 低空风切变复飞      | FAA AC 00-50A <https://rosap.ntl.bts.gov/view/dot/69875/dot_69875_DS1.pdf>                          | 事件语义/阶段顺序                                                                                                                  |
| 客舱失压/应急下降   | ICAO 应急下降资料 <https://www.icao.int/filebrowser/download/92696?fid=92696>                       | 事件语义/阶段顺序                                                                                                                  |
| 火山灰              | UK CAA Volcanic Ash <https://www.caa.co.uk/safety-initiatives/safety-projects/volcanic-ash/>        | 事件语义/阶段顺序                                                                                                                  |

## 六个场景

| 场景 ID                             | 呼号 | 机型 | 演示时长 | 关键阶段/事件                                      |
| ----------------------------------- | ---- | ---- | -------- | -------------------------------------------------- |
| `EXT-QF32-ENGINE-FAILURE`           | XTR1 | A388 | 150 s    | SIN 起飞爬升 → 单发非包容失效（7700）→ 返场        |
| `EXT-BA9-VOLCANIC-ASH`              | XTR2 | B744 | 180 s    | LHR 巡航 → 火山灰 → 发动机重启 → CGK 备降          |
| `EXT-SFO-WINDSHEAR-GO-AROUND`       | XTR3 | B738 | 90 s     | SFO 短五边 → 风切变 → 复飞爬升/等待                |
| `EXT-AL243-EXPLOSIVE-DECOMPRESSION` | XTR4 | B738 | 120 s    | ITO 24,000 ft → 爆炸性释压 → 紧急下降 → OGG 备降   |
| `EXT-POLAR-CABIN-PRESSURE`          | XTR5 | B77W | 180 s    | PEK 极地航路 → 客舱失压 → 紧急下降 → ANC 备降      |
| `EXT-UA1549-DUAL-ENGINE`            | XTR6 | A320 | 80 s     | LGA 起飞 → 双发失效（7700）→ 无动力滑翔 → 水面迫降 |

固定探针：`hex a1b001..a1b006`，呼号 `XTR1..XTR6`，`emergency:true`，不参与落地调度。

## 实现位置

- `src/sources/demo/extremeAirports.js`：16 个机场坐标与 OurAirports 出处。
- `src/sources/demo/extremeScenarios.js`：场景表、waypoint 采样/航迹/航路折线/参考 URL。
- `src/sources/demo/routes.js`：把 `EXTREME_ROUTES` 追加到 `DEMO_ROUTES`（现共 34 条：12 常规 + 4 盘旋 + 12 机动姿态 + 6 极端）。
- `src/sources/demo/fleet.js`：waypoint 路由度量、普通机队排除 waypoint、XTR1–XTR6 固定探针、`demoRow` 采样。
- `src/ui/demoScenarioPanel.js` / `.css`：动态模拟面板、计划航线/已飞轨迹/事件节点、模型姿态、相机跟随。
- `src/main.js`：仅 `?demo=...` 时动态挂载面板，暴露 `__variflightDemoScenario`。
- `test/unit-attitude-fleet.test.js`：场景/探针/采样单测（2026-12-29 自 `test/unit.test.js` 按职责拆出）。
- `scripts/verify-extreme-scenarios-ego.mjs`：6 场景运行态验收与截图。

普通 demo 机队只分配非 waypoint 航路（12 常规 + 4 姿态），避免 1000 架普通飞机去飞极端航路；极端航路只由固定探针和动态模拟器使用。

## 动态模拟 API

浏览器控制台或验收脚本可用：

```js
globalThis.__variflightDemoScenario.open(0); // 打开并自动播放
globalThis.__variflightDemoScenario.pause();
globalThis.__variflightDemoScenario.seek(0.5); // 停在中段，便于截事件阶段
globalThis.__variflightDemoScenario.reset();
globalThis.__variflightDemoScenario.getState();
```

面板按钮：播放/暂停、重置、定位（总览）、跟随（近景）、0.5×/1×/10×/30× 快捷档与无级倍速滑块。计划航线蓝色、已飞轨迹绿色、事件点/标签黄色；事件标签只显示当前航段附近。

## 验证

- 单测：`npm run test:unit` → 280/280 通过。
- 类型：`npm run typecheck` 通过。
- Lint：`npm run lint:strict` 通过。
- 构建：`npm run verify:build` 通过（`demoScenarioPanel`、`extremeScenarios` 独立 chunk）。
- 模型资产：`npm run check:model-assets` 通过（94 models）。
- 格式：本轮改动文件 `prettier --check` 通过；全仓 `format:check` 仍会被既有的 `src/styles.css` 等未提交文件与临时排查脚本影响，未整体格式化。
- 运行态：`scripts/verify-extreme-scenarios-ego.mjs` 逐场景打开、seek 到 50%、强制渲染后截图；6 场景均 `modelReady:true`，飞机屏幕坐标落在画面中心 `(640,400)`，计划航线/已飞轨迹/事件实体均存在。

## 已知限制

- 合成航路不是真实航迹；真实调查报告只用于事件语义与阶段顺序。
- ego 浏览器后台页会节流 Cesium 渲染循环，验收脚本在截图前强制 `viewer.scene.render()` 两帧，让 `Model._modelMatrix` 追上当前采样；正常前台渲染无需此步。
- 面板跟随复用实时模式的 `viewer.trackedEntity` + `applyTrackedCameraFrame`，滚轮/拖拽不退出；demo 飞机实体用透明 1px 点提供 EntityView 所需包围球，点本身可被 `scene.pick` 命中，已通过 `pickRegistry` 登记为独立 pick owner，实时航班点击不会误清跟踪。
- 跟随 `viewFrom` 是固定 ENU 偏移（初始 480 m），不随航向自动转到机尾；需要追尾视角时手动拖拽调整，避免与实时模式产生坐标系跳变。

# 大文件拆分记录（R-4 / R26 更新）

更新时间：2026-12-22

## 已落地

| 原文件 | 抽出的模块 | 职责 | 行数变化 |
|---|---|---|---:|
| `src/ui/flightDetailCard.js` | `flightDetailHistory.js` | 收藏/分享 localStorage、损坏降级、12 条上限 | 2,046 → 1,971 → 现 1,133（`flightDetailCardPaint.js` 930 行） |
| `src/ui/flightDetailCard.js` | `flightDetailFormatters.js` | 时钟、相对时间、航线标签、历史条目（纯函数） | 同上 |
| `src/ui/flightDetailCard.js` | `flightDetailWeather.js` | METAR/TAF/当前天气请求、按当前机场丢弃过期响应 | 同上 |
| `src/layers/flights/queries.js` | `queriesInventory.js` / `queriesMethods.js` | 只读验证面 / 查询方法拆分 | 1,177 → 现 `queriesMethods.js` 1,130 |
| `src/layers/flights/motion.js` | 运动学辅助模块（拆出后职责收敛） | 外推/预测状态机 | 1,153 → 908 |
| `src/data/weatherAirports.js` | 动态 `import()` in `src/ui/weatherSuite.js` | 机场天气查表按需加载 | 1,807（已移出首屏静态图） |

`test/unit-module-boundaries.test.js` 保持 4 组边界断言：新模块不得反向 import 控制器、不得读 `document`；`test/unit-detail-history.test.js` 覆盖收藏/分享去重、上限、损坏 JSON、存储拒绝。

## 仍高于 1,000 行（2026-12-22 实测）

| 文件 | 当前行数 | 类型 | 建议下一刀 |
|---|---:|---|---|
| `src/layers/flights/assets/liveryPalette.js` | 5,936 | 自动生成查表 | 不手拆；由 `tools/build-livery-palette-full.mjs` 改为生成 JSON/按航司分组懒加载（需同步改 `modelSpec.js` 的同步调用或预加载） |
| `src/domain/liveryManifest.js` | 4,756 | 自动生成查表 | 不手拆；生成器改为输出 JSON + 按家族懒加载，`farAssets.js`/`liveryRegistry.js` 改异步或构建期内联 |
| `src/layers/flights/aircraftLightAnchors.js` | 3,672 | 自动生成查表 | 不手拆；由灯光审计脚本生成 JSON，按家族按需加载；当前随 `flightsLayer` 加载，已受体积预算门禁约束 |
| `src/data/weatherAirports.js` | 1,807 | 自动生成查表 | 已动态 import；保持按需加载即可 |
| `src/styles/04-settings-panels.css` | 1,489 | 样式 | 低风险：按设置面板选项卡拆分 CSS 文件并由入口汇总，或压缩重复属性 |
| `src/ui/flightDetailCard.js` | 1,133 | 交互 UI | 把 `paint()` 拆成 `paintIdentity/paintRoute/paintWeather/paintDiagnostics`，降低单函数复杂度 |
| `src/layers/flights/aircraftPose.js` | 1,131 | 姿态 | 先补姿态单测，再按读取/滤波/驱动分组 |
| `src/layers/flights/queriesMethods.js` | 1,130 | 查询 | 按 `describe/inventory/track` 三类纯描述函数拆出 |
| `server/providers/aircraft/opensky.js` | 1,042 | 服务端代理 | 拆分入口路由与刷新/缓存策略（`openSkySnapshotRefresh.js`），保留现单测 |
| `src/ui/airportDetail.js` | 1,034 | 交互 UI | 先补 DOM 边界测试再拆渲染/请求 |

## 治理约定（R26）

- 自动生成查表（preceded by “自动生成/生成脚本”注释）**禁止手改**，改造必须回到生成脚本。
- 新增/扩大静态依赖前先看 `docs/performance/BUNDLE_BUDGET.md`；`npm run budget:bundle` 是硬门禁。
- 拆分顺序：先自动生成表（改生成器 + 懒加载）→ CSS → 交互 UI/服务端；每刀先补边界测试，禁止一次性大重构。
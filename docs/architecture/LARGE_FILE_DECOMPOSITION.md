# 大文件拆分记录（R-4）

更新时间：2026-12-09

## 已落地

| 原文件 | 抽出的模块 | 职责 | 行数变化 |
|---|---|---|---:|
| `src/ui/flightDetailCard.js` | `flightDetailHistory.js` | 收藏/分享 localStorage、损坏降级、12 条上限 | 2,046 → 1,971 |
| `src/ui/flightDetailCard.js` | `flightDetailFormatters.js` | 时钟、相对时间、航线标签、历史条目（纯函数） | 同上 |
| `src/ui/flightDetailCard.js` | `flightDetailWeather.js` | METAR/TAF/当前天气请求、按当前机场丢弃过期响应 | 同上 |
| `src/layers/flights/queries.js` | `queriesInventory.js` | `getModelInventory` / `getAllContacts` 只读验证面 | 1,177 → 1,215（含注释） |

`test/unit-module-boundaries.test.js` 增加 4 组边界断言：新模块不得反向 import 控制器、不得读 `document`；`test/unit-detail-history.test.js` 覆盖收藏/分享去重、上限、损坏 JSON、存储拒绝。

## 仍高于 1,000 行

| 文件 | 当前行数 | 高耦合点 | 建议下一刀 |
|---|---:|---|---|
| `src/ui/flightDetailCard.js` | 1,971 | `paint()` 同时读 weather/airport/photo/history/state，DOM 选择器散落 | 把 `paint()` 拆成 `paintIdentity/paintRoute/paintWeather/paintDiagnostics` 四个渲染函数，仍留在同文件，先降单函数复杂度 |
| `src/layers/flights/queries.js` | 1,215 | `setParams` 直接改 `flightState`、调 `parts.rendering/tracking`；`_describeFlight` 依赖 10+ 个闭包 | 先抽 `setParams` 到 `queriesParams.js`（注入 flightState/parts），再抽 `_describeFlight` 的纯描述层 |
| `src/layers/flights/motion.js` | 1,153 | `_extrapolateFix` / `_deadReckon` / `_heldDisplayFloorM` 共用 Cesium 类型、ENU 偏移和层策略常量 | 抽 `motionExtrapolate.js`（纯数学，注入 Cesium/arcOffsetEnu/策略常量），motion 只保留状态机 |

这三处不是“不能再拆”，而是拆出去需要同时搬 10+ 个闭包依赖；在没有对应单测之前硬拆会把渲染时序风险放大。本轮先完成低风险、可单测的三块，剩余按上表顺序做，每刀都先补边界测试。

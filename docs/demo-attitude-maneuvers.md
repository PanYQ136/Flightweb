# 离线演示：12 条机动姿态航路（ATT5–ATT16）

## 目的

`ATT1–ATT4` 是四个同高度小圆盘旋，只能演示左右缓转。本模块追加 12 条在**高度、航向、坡度**上组合变化的合成航路，让离线机队能稳定看到螺旋、俯冲、急转、八字、半筋斗等姿态，补足实机 ADS-B 很难等到的样本。

> 航路是合成的演示几何，不代表任何真实飞行程序、机动规范或运行建议，仅用于渲染/姿态/跟踪的离线回归。

## 12 条航路

| 呼号  | 航路 ID             | 姿态         | 速度   | 高度变化         | 几何                     |
| ----- | ------------------- | ------------ | ------ | ---------------- | ------------------------ |
| ATT5  | `ATT-R-SPIRAL-UP`   | 右螺旋上升   | 240 kt | 8,000→24,000 ft  | 半径 5 km，1.5 圈        |
| ATT6  | `ATT-L-SPIRAL-DOWN` | 左螺旋下降   | 240 kt | 24,000→8,000 ft  | 半径 5 km，1.5 圈，反向  |
| ATT7  | `ATT-U-DIVE`        | U 型俯冲     | 250 kt | 16,000↔10,000 ft | 东向 20 km，正弦高度     |
| ATT8  | `ATT-STEEP-CLIMB`   | 大仰角爬升   | 250 kt | 12,000→18,000 ft | 东向 12 km 直线          |
| ATT9  | `ATT-STEEP-DESC`    | 大俯角下降   | 250 kt | 18,000→12,000 ft | 东向 12 km 直线，反向    |
| ATT10 | `ATT-CHANDELLE`     | 急转爬升     | 230 kt | 14,000→17,000 ft | 半径 4 km，180° 半圆     |
| ATT11 | `ATT-LAZY-EIGHT`    | 懒八字       | 230 kt | 16,000±900 ft    | 双叶 3.5 km 八字         |
| ATT12 | `ATT-S-TURN`        | S 形转弯     | 250 kt | 16,000 ft 平飞   | 东向 16 km，±2.2 km 正弦 |
| ATT13 | `ATT-WINGOVER`      | 大坡度掉头   | 230 kt | 16,000 ft 平飞   | 半径 2.2 km，180° 半圆   |
| ATT14 | `ATT-IMMELMANN`     | 半筋斗翻转   | 230 kt | 14,000→18,000 ft | 半径 3 km，180° 半圆     |
| ATT15 | `ATT-SPLIT-S`       | 半滚倒转俯冲 | 250 kt | 18,000→14,000 ft | 半径 3 km，180° 半圆     |
| ATT16 | `ATT-PORPOISE`      | 波浪起伏     | 250 kt | 16,000±1,500 ft  | 东向 18 km，3 个周期     |

每条航路 96 个密集 waypoint，`kind:'maneuver'`、`maneuver:true`，`from/to` 用 `MNV` 占位；时长由路径长度与速度算出。

## 固定探针

- 呼号 `ATT5`–`ATT16`，hex `a1c001`–`a1c012`，机型 `B738`，运营人 `Attitude Demo`。
- 12 架探针按 4 列 × 3 行站点网格分布（纬度 30.4/29.95/29.5，经度 119.35/119.9/120.45/121.0），避开 `ATT1–ATT4` 的上海小圆区域。
- 起始进度 `(index × 0.07) % 1`，同一时刻 12 架处在不同机动阶段。
- 不参与落地调度（`landingRank:null`），普通机队不会分配 `maneuver` / `waypoints` 航路。

## 视觉姿态放大（仅演示）

真实客机的姿态限幅（`src/domain/attitude.js`）是俯仰 ±8°、滚转 ±15°，螺旋/U 型俯冲在画面上会被压成缓转。为让演示探针的“姿态”看得清：

- `demoRow` 对 `kind:'maneuver'` 的行输出 `aerobatic:true`；
- `normalizeReadsbAircraft` 透传该字段，`records.js` 写入 `meta.aerobatic`；
- `targetAttitude` 在 `meta.aerobatic === true` 时使用 `aerobatic` 限幅：俯仰 ±28°、滚转 ±50°。

该标记只由离线演示探针产生，实时 ADS-B 观测不会设置，真实航班仍走原机型限幅。

## 实现位置

- `src/sources/demo/attitudeManeuvers.js`：12 条航路生成器与站点网格。
- `src/sources/demo/routes.js`：把 `ATTITUDE_MANEUVERS` 追加进 `DEMO_ROUTES`，现共 34 条（12 常规 + 4 盘旋 + 12 机动 + 6 极端）。
- `src/sources/demo/fleet.js`：`maneuver` 路由度量、普通机队过滤、12 架探针、`demoRow` 采样与 `aerobatic` 标记。
- `src/domain/attitude.js`：`aerobatic` 视觉限幅。
- `src/layers/flights/records.js` / `src/sources/live/aircraft.js`：`aerobatic` 字段透传。
- `scripts/verify-attitude-maneuvers-ego.mjs`：运行态逐架采样、跟随截图。

## 验收

```powershell
node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-attitude-fleet.test.js
npm run typecheck
node scripts/run-ego.mjs scripts/verify-attitude-maneuvers-ego.mjs
```

页面：`http://127.0.0.1:4320/?verify=1&demo=1000`。脚本会等待两个 30 s 演示帧，统计 12 架探针的位移、高度变化、航向变化，并抓取 ATT5/ATT7/ATT11/ATT13/ATT15 截图。

## 来源

- Cesium `Transforms.headingPitchRollToFixedFrame`（模型姿态矩阵）：<https://cesium.com/learn/cesiumjs/ref-doc/Transforms.html#.headingPitchRollToFixedFrame>
- Cesium `Model.fromGltfAsync`（模型加载）：<https://cesium.com/learn/cesiumjs/ref-doc/Model.html>

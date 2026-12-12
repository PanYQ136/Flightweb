# 机头/机尾朝向：近景资产分帧与 heading 偏移

## 结论

机模朝向不能再按「近景 / 远景」两档一刀切。FSLTL 近景资产内部至少有两套坐标帧：

| 资产组 | 典型 URL | 机头本地轴 | heading 偏移 |
| --- | --- | --- | --- |
| wide / line / 近景整机涂装 | `/models/fsltl/<family>/<family>-wide.glb`、`-line.glb`、`<family>/liveries/*.glb` | **+X** | **0°** |
| 官方底模 / 烘焙整机 | `/models/fsltl/official/<TYPE>.glb`、`/models/fsltl/baked/<TYPE>_<CODE>.glb` | **−Y** | **270°** |
| SF34 CSL 备用整机 | `/models/fsltl/sf34/csl/*.glb` | **−X** | **180°** |
| 远景 / CSL / FR24 / 老涂装 | `/models/*.glb`、`/models/csl/**`、`/models/fr24/**`、`/models/liveries/**` | −Y | **180°** |

`src/layers/flights/policy.js` 的 `modelHeadingOffsetDeg(tier, modelUrl)` 现在优先按 URL 判定；只有 URL 缺失时才退回 tier。`rendering.js` 与 `trackedModelDriver.js` 都把该偏移写入每个 `Model` primitive 的 `_gevHeadingOffsetDeg`，逐帧姿态更新时读取各自的值。

## 根因

2026-12-12 的运行态验证发现，`<family>-wide.glb` 的实际机头在 Cesium 局部 **+X**，正确偏移是 **0°**；旧代码把所有近景 FSLTL 统一设为 **270°**，导致 B737/B738/A320/BCS1 等 23 个铰链族（默认走 wide 底模）普遍横着飞 90°。

同时，`official/<TYPE>.glb` 的机头在本地 **−Y**，270° 才是正确的。把近景统一改成 0° 会修好 wide，却会把官方底模转坏。因此必须按资产 URL 分组，而不是只按 tier。

## 实机证据

`?verify=1&demo=1000&showcase=1` 下逐型抽检，相机放在目标侧向、航向对齐屏幕右侧：

- `SHW033` / BCS1，`/models/fsltl/bcs1/bcs1-wide.glb`，航向 90.3°：
  - offset 0°：机头朝右（东），正确；
  - offset 270°：只见机尾，横飞 90°。
- `SHW000` / B789，`/models/fsltl/b789/b789-wide.glb`，航向 153.3°：
  - offset 0°：机头朝右（东南），正确；
  - offset 270°：只见机尾。
- `SHW015` / B788，`/models/fsltl/official/B788.glb`，航向 167.3°：
  - offset 270°：机头朝右，正确；
  - offset 0°：侧向错误。
- `SHW032` / SF34，`/models/fsltl/official/SF34.glb`，航向 154.6°：
  - offset 270°：机头朝右，正确；SF34 CSL 仅在官方底模缺失时作为备用。
- 远景 `WJA6061` / B737，`/models/b737.glb`，航向 89.8°：
  - offset 180°：机头朝右，正确。

## 兼容与回归

- `aircraftLights.js` 的 `toModelSpace()` 仍按源 glTF 轴表换算，偏移变化只影响机体朝向，不改变灯位与机体的相对贴合；改后需在网页端复核航行灯/信标是否仍在翼尖和机腹。
- `tools/audit-model-orientation.mjs` 是离线辅助：读取 GLB 节点世界变换与顶点，按资产组输出 raw 机头轴与期望偏移。脚本已按 wide / official / baked / SF34 CSL 分组，当前全量 197 个 GLB 审计 197 OK；但最终仍以运行态侧视截图为准，离线结果不能单独替代实机验收。
- 单元测试 `test/unit.test.js` 已覆盖 wide / official / baked / 近景涂装 / SF34 CSL / 远景 CSL 六类 URL。

## 来源

- Cesium `Transforms.headingPitchRollToFixedFrame`：<https://cesium.com/learn/cesiumjs/ref-doc/Transforms.html#.headingPitchRollToFixedFrame>
- glTF 2.0 节点变换与四元数：<https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#transformations>

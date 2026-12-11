# FSLTL 襟翼铰链泛化管线

## 脚本顺序

1. `audit-fleet-animations.mjs`：全量静态审计 GLB 节点、网格、动画通道、姿态表匹配和候选面板，输出验证台清单 `animation-audit.json`。
2. `scan-fsltl-glb.mjs`：解析 GLB 节点、动画、襟翼/副翼/扰流板/起落架候选，生成 `flap-scan-report.json`。
3. `classify-fleet.mjs`：按候选网格数量分级，生成 `fleet-flap-capability.json`。
4. `make-profiles.mjs`：为可分离襟翼模型生成草稿 profile，默认 `approved: false`。
5. 人工核对 profile：面板节点、左右侧别、内/外/襟副翼分组、机翼网格、滑轨整流罩。
6. `batch-build-flaps.mjs`：只构建 `approved: true` 的 profile；草稿默认跳过。
7. `validate-built.mjs`：对 `*_hinged.glb` 跑 glTF Validator，输出错误/警告统计。

## 适配分级

- `eligible_profile`：有独立襟翼网格，可走铰链 pivot + cove + 后退下偏流程。
- `partial_manual`：襟翼网格很少或分组不清，必须人工核对后再处理。
- `armature_or_bone_manual`：只有骨骼/空节点，需先确认子网格归属或复用原骨架。
- `merged_or_no_separate_flap`：襟翼合并在机翼蒙皮里，不能直接套铰链；要先在 Blender 里切分面板。

## 已确认限制

- 窄体机（A320/B737 一类）扫描不到独立襟翼节点，说明当前烘焙资产把襟翼蒙皮和机翼合并了。
- E290 一类已有 Armature/Bone 结构，优先复用原骨架，不建议另建 pivot。
- 草稿 profile 的分组按展向顺序猜测，上线前必须在 Cesium 验证台看 0/50/100% 三档。
- 转子候选只按节点/动画名识别；若烘焙轨道本身是静止常量，验证台会显示候选但矩阵不变化，需回源 glTF 复查。
- 角度和后退量仍是通用初始值；精确档角需按机型 FCOM 或 FSLTL XML 标定。

## 参考实现

- B789  curated 参考：`profiles/FSLTL_B789.curated.profile.json`
- 现有已验证资产：`FSLTL_B789_hinged.glb`
- 运行时驱动：`src/layers/flights/aircraftFlaps.js`，只读 `originalMatrix` / `matrix` 公开属性。
- 验证台：`__demo_fsltl.html`，读取 `animation-audit.json` 后可搜索、筛选并切换全量 GLB；非 B789 参考件不套用已标定灯位和热浪锚点。

## 官方依据

- Cesium `ModelNode`：`matrix` 为局部矩阵，`originalMatrix` 为原始矩阵。
- Khronos glTF：节点 hierarchy、mesh、skin/animation 标准结构。
- Blender Bisect：可按平面切割网格，Fill 会继承相邻拓扑；本管线只切下翼面后缘。

## 工具链镜像

- 代码唯一源：`01-运行核心/flight-web/tools/flap-pipeline`（受 git 管理）。
- 运行数据镜像：`04-工具链/pipelines/flap-pipeline`，保留 `profiles/`、`output/` 与 `output/logs/`。
- 镜像目录内的脚本和本文是副本，不要直接修改；改脚本只改代码源，再覆盖镜像。
- 校验与同步：

```bash
node tools/flap-pipeline/sync-mirror.mjs
node tools/flap-pipeline/sync-mirror.mjs --write
```

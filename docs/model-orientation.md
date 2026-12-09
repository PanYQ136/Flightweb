# 机头/机尾朝向：近景 FSLTL 模型 180° 反向修复

## 现象

离线演示里选中 FSLTL 近景客机（如 ATT8 / B738）后，侧视可见飞机**尾朝前、机头朝后**，即沿航向倒飞。远景机队的旧模型/CSL 模型没有这个问题。

## 根因

渲染层原先对所有 3D 模型统一加 `MODEL_HEADING_OFFSET_DEG = 180`：

```js
heading = course + 180;
```

这个 180° 是为旧模型（`public/models/*.glb` 与 `public/models/csl/**`）设置的：它们的机头在模型局部 **−X**，与 Cesium `headingPitchRollToFixedFrame` 的 heading-0 方向相反。

但选中机使用的是 `public/models/fsltl/**` 近景模型。这些 GLB 的根节点是 `FSLTL_YAW`（绕 Y 轴 90°），旋转后机头落在局部 **+X**，不需要再加 180°。于是同一个全局偏移把近景机头转到了航向反方向。

## 实机模型证据

用项目内 GLB 解析脚本读取顶点包围盒，按长轴两端最高点判断垂尾位置（垂尾端=机尾）：

| 模型                            | 根节点    | 长轴范围 (m)     | 垂尾端 | 机头方向 |
| ------------------------------- | --------- | ---------------- | ------ | -------- |
| `fsltl/b738/b738-wide.glb`      | FSLTL_YAW | X −22.63…+17.13  | −X     | **+X**   |
| `fsltl/a320/a320-wide.glb`      | FSLTL_YAW | X −21.15…+16.51  | −X     | **+X**   |
| `csl/types/b738.glb`            | node1     | X −19.79…+19.79  | +X     | **−X**   |
| `airplane.glb`（旧远景）        | Object_13 | X −25.76…+25.76  | +X     | **−X**   |

结论：近景 FSLTL 与远景旧模型/CSL 的机头轴向相反，不能共用一个全局偏移。

注：A388、B737 等翼展大于机身长度的型号，包围盒最长轴落在翼展方向 Z，不代表机身轴；其机身仍沿 X，已用运行态截图抽检确认。

## 修复

`src/layers/flights/policy.js`：

```js
export function modelHeadingOffsetDeg(tier) {
  return tier === 'near' ? 0 : MODEL_HEADING_OFFSET_DEG;
}
```

`src/layers/flights/rendering.js`：

- 每个 Model primitive 创建时写入 `model._gevHeadingOffsetDeg = modelHeadingOffsetDeg(spec.tier)`；
- `_modelMatrix()` 增加 `headingOffsetDeg` 参数，三处调用（机队模型、追踪模型创建、追踪模型每帧更新）都传该模型自己的偏移；
- 远景/CSL 仍为 180°，近景 FSLTL 为 0°。

## 运行态验收

`scripts/verify-nose-tail-ego.mjs` 选 ATT8（航向 90°、向东平飞），把相机固定在目标正南 320 m、朝北看（屏幕右=东），再固定到正北朝南看（屏幕右=西）：

- 正南朝北：机头朝右（东）——正确；
- 正北朝南：机头朝左（东）——正确；
- 模型矩阵局部 +X 与东向单位向量点积为正，说明机头指向东。

截图：`screenshots/nose-south-looking-north.png`、`nose-north-looking-south.png`。

## 来源

- Cesium `Transforms.headingPitchRollToFixedFrame`（模型姿态矩阵）：<https://cesium.com/learn/cesiumjs/ref-doc/Transforms.html#.headingPitchRollToFixedFrame>
- glTF 2.0 节点变换与四元数：<https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#transformations>

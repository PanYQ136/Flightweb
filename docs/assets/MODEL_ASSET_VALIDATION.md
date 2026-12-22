# 模型资产校验（P2-5）

## 两条门禁

```powershell
npm run check:model-assets   # 注册表与生成文件同步 + 94 个远景 GLB 真实可读
npm run verify:assets        # 远景/近景两套模块的结构、边界、外链与孤儿文件
```

## 覆盖范围

- 远景：`data/model-assets.json` 的 94 个家族 GLB，逐个检查文件存在、GLB 头、JSON 块、图元、POSITION、三角面、包围盒和自包含外链。
- 远景涂装：`liveryManifest` 中 4,325 个涂装 GLB，检查结构、非索引图元三角面计数和跨模块边界。
- 近景：63 个官方底模（`/models/fsltl/official/<TYPE>.glb`，按 `server.mjs` 回源到 `02-成品资产/out/fsltl-baked/FSLTL_<TYPE>.glb`）、190 个 baked 整机涂装（以 `fsltlBakedLiveries.json` 注册表与 `verify:assets` 输出为准；旧文档 192 为过期口径），以及所有 wide/line、涂装、姿态 URL。
- 外链贴图不再一律判失败：A388/SU95 真涂装故意外链 2K 图集，validator 会按 GLB URL 解析相对路径并确认目标文件存在。
- 非索引图元按 `POSITION.count / 3` 计入三角面，避免把 FSLTL 烘焙 GLB 误判为“没有三角面”。

## 当前结果

- `check:model-assets`：94 个，失败 0，三角面合计 810,802。
- `verify:assets`：远景 4,419 个文件 0 失败；近景 555 个 URL（63 个官方底模 + 190 个 baked 涂装等）0 失败；边界干净。已知资产基线（数量/姿态/铰链/A388/接受遗留）见 `docs/assets/KNOWN_ASSET_BASELINE.md`。
- R-7（2026-12-09）已删除 11 个未被运行时引用的近景历史文件（`a320-uv-v2.glb`、`b789-clean.glb`、`b789-csn.glb`、`b78x/*`、`e170/*`、`e190/*`）；`verify:assets` 现在 0 个 orphan warning，资产锁同步重扫。

## 验证记录

- 修复前 `npm run verify:assets` 在 Node 22 直接报 `ERR_IMPORT_ATTRIBUTE_MISSING`，校验完全跑不起来。
- 首次跑通后暴露 4 个 B789 远景涂装“没有三角面”的误报，根因是只统计了索引图元；已按非索引分支修正。
- 官方底模与 baked 涂装现在按服务端真实回源路径校验，不再对 `public/models/fsltl/official` 产生假 404。

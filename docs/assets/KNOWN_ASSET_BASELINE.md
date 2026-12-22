# 已知资产基线（R26，2026-12-22）

本文件把 FlightWeb 近景/远景资产的**正常基线**与**已接受遗留**固定下来。每次
relift / retuck / 改 pose / 换涂装包后执行：

```powershell
npm run ci:assets            # verify:assets + hinge + pose + A388 结构门禁
npm run verify:asset-baseline # 与 known-asset-baseline.json 逐项对比
```

`verify:asset-baseline` 的机器可读基线是 `docs/assets/known-asset-baseline.json`，
任一项漂移即退出码 1；确认是预期变化时，在同一次改动中同时更新 JSON 与本文件。

## 1. 数量基线（`verify:assets` 实测）

| 模块 | 指标 | 基线 | 说明 |
|---|---|---:|---|
| 远景 far | 机型家族 | 94 | `data/model-assets.json` |
| 远景 far | URL 总数（家族底模 + 涂装） | 4,419 | 94 + 4,325 套远景涂装 GLB |
| 远景 far | 三角面合计 | 18,268,656 | 2026-12-22 `verify:assets`（安全清理后） |
| 近景 near | 类型 | 63 | `NEAR_MODULE.types` |
| 近景 near | 官方底模 | 63 | `fsltlOfficialBases.json`，`/models/fsltl/official/<TYPE>.glb` 回源 baked |
| 近景 near | baked 整机涂装 | **190** | `fsltlBakedLiveries.json` 注册表；旧文档写的 192 为过期口径，以本表为准 |
| 近景 near | URL 总数 | 555 | 2026-12-22 `verify:assets`（0 failed） |
| 近景 near | 三角面合计 | 8,444,663 | 2026-12-22 `verify:assets`（安全清理后） |
| 近景 near | poses JSON | 94 | 全通道静态审计 0 硬违规 |
| 运行资产 | `public/models` 体积 | ~4.28 GB / 7,697 文件 | 不入库；由 lock + 7z 恢复 |

## 2. 门禁基线（`npm run ci:assets`）

| 门禁 | 基线 | 失败含义 |
|---|---|---|
| `verify:assets` | far 0 failed、near 0 failed、边界 0 违规、0 orphan | URL/GLB 结构或两套模块边界破坏 |
| `verify:hinge-safety` | 21 个铰链族，unsafe/frozen **0** | `flap-hinges.json` 出现会被运行时冻结的元数据 |
| `verify:pose-safety` | 8 族，errors 0（明细见 `known-asset-baseline.json`） | 绑定节点超行程、坏四元数或绑定数不足 |
| `verify:a388` | 32/32 通过，errors 0 | A388 retuck/relift 结构偏离（313 节点、11 襟翼转轴、`flap_ratio` 11 通道等） |

姿态安全 8 族基线（2026-12-22）：`a306/a306f` bound=13 dropped=0 maxDeg=28
maxTranslate=0.79m；`a30b/a30bf` bound=25 dropped=2（>90° 作动筒保护性剔除）；
`b734/b734f` bound=37 dropped=0 maxDeg=30 maxTranslate=0.51m；`bcs1` bound=14
maxDeg=42.5 maxTranslate=0.68m；`bcs3` bound=34 maxDeg=42.3 maxTranslate=0.68m。

R25 起 `a306 / a30b / b734 / bcs1 / bcs3` 及其派生型改回 FSLTL 原厂 poses 姿态
通道；`a388` 32 套涂装由 `tools/relift-a388-liveries.mjs` 重建
`libxplanemp/controls/flap_ratio`（11 转轴节点 rotation 通道）。

## 3. 已接受遗留（不是回归）

| ID | 涉及 | 现象 | 结论 / 证据 |
|---|---|---|---|
| `fixed-gear-a21n-b77w` | A21N、B77W | 起落架固定放下 | 官方底模无独立 gear 通道；R21 运行态全通道报告确认 |
| `fixed-gear-dhc6` | DHC6 | 固定起落架 | 上单翼固定起落架机型，姿态表无收放通道 |
| `static-dark-blocks-a319-b788-b78x-a333f` | A319、B788、B78X、A333F | 翼面/机身暗块 | FLAPS 0 与 0.55 两态位置一致，属静态网格/阴影，非襟翼驱动缺陷 |
| `a388-narrow-seam` | A388 32 套 | 动画 t=0 涂装蒙皮窄接缝 | 源涂装几何固有；R21 判定需重烘源 GLB 才能完全闭合，不属于驱动故障 |
| `protective-drops-r21` | 多族 | R21 运行态审计累计 22 poseDropped / 46 flapDropped | 全部为防破碎保护性剔除；R25 后静态姿态门禁 8 族 errors=0、A388 32/32 |

运行态截图留档（本机日志，不入库）：

- R25 姿态/襟翼复核：`D:\FlightWeb\_logs\pivotfix-20261221\diag\r25-*.png`
- R21 全族运行态 63/63 截图与报告：`D:\FlightWeb\_logs\r21-fsltl\R21-验收报告.md`
- A388 retuck/relift 报告：`D:\FlightWeb\_logs\a388-relift\retuck-audit.json`、`relift-report.json`

## 4. 变更规则

1. 改 `public/models/fsltl/**` 的 pose、hinge、relift、retuck 或注册表后，必须重跑
   `npm run ci:assets && npm run verify:asset-baseline`。
2. 新增/删除合法涂装或机型，会改变 `inventory`；同步更新本文件与 JSON，禁止绕过门禁。
3. 任何“看起来像回归”的疑似项，先对照第 3 节；不在表内的新异常按缺陷处理，不得直接加入已知遗留。
4. 截图成功即删、失败留档；保留的报告 JSON 与本文件基线同日期可追溯。
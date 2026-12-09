# 涂装清单（liveryManifest）生成与维护

## 结论

`src/domain/liveryManifest.js` 是**磁盘扫描产物**，不是手写配置。当前 4,756 行、94 个机型家族、4,711 条涂装，全部由 `tools/build-livery-manifest.mjs` 生成。

手改该文件会与磁盘 GLB 脱节：清单里有、磁盘没有 → 运行时 404 → 该航班从 3D 模型降级成 2D 图标。因此只允许改生成器或增删 GLB，再重新生成。

## 数据流

```
public/models/liveries/<family>/<AIRLINE>.glb
        │  readdir + stat（跳过 <1024 B 的残件）
        ▼
tools/build-livery-manifest.mjs
        │  Prettier 格式化，保证 format:check 通过
        ▼
src/domain/liveryManifest.js   { <family>: ['CCA', ...] }
        │
        ▼
src/data/liveryRegistry.js     family + airline → 涂装 URL
```

## 生成

```powershell
cd D:\FlightWeb\01-运行核心\flight-web
npm run build:livery-manifest
```

输出示例：`livery manifest: 94 families, 4711 liveries`。

新增涂装：

1. 把 `CCA.glb` 放进 `public/models/liveries/<family>/`。
2. 运行上面的生成命令。
3. 跑 `npm run check:livery-manifest` 与 `npm run verify:assets`。
4. 在 Cesium 验证台确认该涂装能加载、没有 404。

## 校验

```powershell
npm run check:livery-manifest
```

`--check` 只比较、不写文件；清单落后于磁盘时退出码 1，并提示重新生成。`test/unit-livery-manifest.test.js` 另做全量一致性断言：家族集合、每家族代码集合、94/4,711 总数，以及顶层对象冻结。

## 命名规则

- 文件名即航司 ICAO 代码，统一转大写，例如 `cca.glb` → `CCA`。
- 同一家族内代码唯一；重复文件会在磁盘层面冲突，生成器不负责去重。
- 小于 1,024 B 的 `.glb` 视为失败残件，生成时跳过并打印 `suspiciously small`。

## 与近景清单的区别

| 文件 | 内容 | 生成方式 |
| --- | --- | --- |
| `src/domain/liveryManifest.js` | 远景家族 → 航司代码（4,711 条） | `tools/build-livery-manifest.mjs` |
| `src/layers/flights/assets/liveryManifest.js` | 近景 B789 涂装 URL（101 行） | `tools/build-livery-set.ps1` + `paint-near-livery.mjs` |
| `src/layers/flights/assets/a388LiveryManifest.js` | A388 真贴图 GLB URL | 资产构建脚本生成，勿手改 |
| `src/layers/flights/assets/su95LiveryManifest.js` | SU95 真贴图 GLB URL | 资产构建脚本生成，勿手改 |

近景 B789 清单的生成器默认底模已改为 `public/models/fsltl/b789/b789-wide.glb`（R-8），不再引用历史备件 `b789-clean.glb`；`CSN.glb` 缺失时生成器直接失败，不会回退到已删除的 `b789-csn.glb`。修改近景涂装前先读 `docs/assets/MODEL_ASSET_VALIDATION.md`，避免把旧底模重新引入主链路。

## 约束

- 涂装 GLB 只存本地，**不得入库、不得分发**；`public/models/liveries/**` 已在 `.gitignore` 中。
- 生成器只扫描 `public/models/liveries`，不会跨目录借资产。
- 新增家族必须同时提供该家族底模，否则 `liveryRegistry` 即使命中 URL 也无法渲染。
- 清单变更后必须过 `npm run format:check`，生成器已内置 Prettier，正常不会失败。

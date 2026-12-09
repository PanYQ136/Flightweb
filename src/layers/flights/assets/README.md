# 资产两套模块（far / near）

本项目把飞机资产**物理与逻辑都切成两套**，互不混用。

| | 远景模块 `far` | 近景模块 `near` |
| --- | --- | --- |
| 何时使用 | 默认态：未点击、未跟随 | 点击某架飞机并进入跟随后 |
| 来源 | 项目自有轻量机模 + 自有涂装 | FSLTL 机模 + FSLTL-Liveries 涂装 |
| 物理根 | `public/models/`、`public/models/csl/`、`public/models/liveries/` | `public/models/fsltl/` |
| 清单 | `src/domain/modelAssets.generated.js`、`src/domain/liveryManifest.js` | `src/layers/flights/assets/nearAssets.js` |
| 规模（2026-11-30） | 94 个家族 / 4805 个 GLB / 2420 万三角面 | 1 个机型（B789）/ 3 个 GLB + 1 张姿态表 |

## 边界规则

1. `far` 不得引用 `/models/fsltl/**`；`near` 不得引用 `/models/liveries/**` 或任何远景底模。
2. 近景缺某航司涂装时**回退到 FSLTL 底模**，不允许借用远景涂装。
3. 任何跨模块取 URL 都会在 `assertInModule()` 抛错，属于硬闸而非约定。
4. `public/models/fsltl/` 下不允许有未被 `nearAssets.js` 引用的孤儿文件。

## 用法

```js
import { resolveModelUrl, resolveLiveryUrl } from './assets/index.js';

resolveModelUrl({ following: false }, { family: 'b789' });   // /models/b789.glb
resolveModelUrl({ following: true }, { family: 'b789' });    // /models/fsltl/b789/b789.glb
resolveLiveryUrl({ following: false }, { family: 'b789', airline: 'CSN' }); // /models/liveries/b789/CSN.glb
resolveLiveryUrl({ following: true }, { family: 'b789', airline: 'CSN' });  // /models/fsltl/b789/b789-csn.glb
```

## 体检

```bash
npm run verify:assets            # 两套都查
node tools/validate-asset-modules.mjs --near --json out.json
```

校验内容：GLB 魔数/版本/长度、图元是否有 POSITION/NORMAL、三角面数、贴图是否内嵌、
外链 .bin、模块越界引用、`fsltl/` 孤儿文件。

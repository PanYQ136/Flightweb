# 资产两套模块（far / near）

本项目把飞机资产**物理与逻辑都切成两套**，互不混用。

| | 远景模块 `far` | 近景模块 `near` |
| --- | --- | --- |
| 何时使用 | 默认态：未点击、未跟随 | 点击某架飞机并进入跟随后 |
| 来源 | 项目自有轻量机模 + 自有涂装 | FSLTL 机模 + FSLTL-Liveries 涂装 |
| 物理根 | `public/models/`、`public/models/csl/`、`public/models/liveries/` | `public/models/fsltl/` |
| 清单 | `src/domain/modelAssets.generated.js`、`src/domain/liveryManifest.js` | `src/layers/flights/assets/nearAssets.js` |
| 规模（2026-12-22） | 94 个家族 / 4419 个 GLB / 1827 万三角面 | 63 个类型 / 555 个 URL / 844 万三角面 |

## 边界规则

1. `far` 不得引用 `/models/fsltl/**`；`near` 不得引用 `/models/liveries/**` 或任何远景底模。
2. 近景缺某航司涂装时**回退到 FSLTL 底模**，不允许借用远景涂装。
3. 跨模块取 URL 由 `tools/validate-asset-modules.mjs` 在构建/验收阶段校验，运行时只走各自模块的 `farAssets.js` / `nearAssets.js`，不提供混合入口。
4. `public/models/fsltl/` 下不允许有未被 `nearAssets.js` 引用的孤儿文件。

## 用法

```js
import { farModelUrl, farLiveryUrl } from './assets/farAssets.js';
import { nearModelUrl, nearLiveryUrl } from './assets/nearAssets.js';

farModelUrl('b789');                    // /models/b789.glb
nearModelUrl('b789', 'base');           // /models/fsltl/b789/b789-wide.glb
farLiveryUrl('b789', 'CSN');            // /models/liveries/b789/CSN.glb
nearLiveryUrl('b789', 'CSN');           // /models/fsltl/b789/liveries/CSN.glb
```

## 体检

```bash
npm run verify:assets            # 两套都查
node tools/validate-asset-modules.mjs --near --json out.json
```

校验内容：GLB 魔数/版本/长度、图元是否有 POSITION/NORMAL、三角面数、贴图是否内嵌、
外链 .bin、模块越界引用、`fsltl/` 孤儿文件。

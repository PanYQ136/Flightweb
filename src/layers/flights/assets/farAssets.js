/**
 * 远景资产模块（far）—— 未点击、未跟随时的**唯一**合法来源。
 *
 * 归属：项目自有的轻量机模 + 同套涂装（`public/models/**` 里除 `fsltl/` 以外的全部）。
 * 边界（硬）：
 *   - 允许：`/models/<family>.glb`、`/models/csl/**`、`/models/liveries/<family>/<AIRLINE>.glb`
 *   - 禁止：任何 `/models/fsltl/**` —— 那是近景模块的资产，两套不可互换。
 *
 * 本模块只描述“有什么、怎么取 URL”，不做加载与缓存；加载沿用既有
 * `src/data/liveryRegistry.js` 与渲染层逻辑，行为不变。
 */
import { MODEL_ASSETS } from '../../../domain/modelAssets.generated.js';
import { LIVERY_MANIFEST } from '../../../domain/liveryManifest.js';

/** 近景模块的物理根，远景模块必须避让。 */
export const NEAR_ROOT = '/models/fsltl/';

export const FAR_MODULE = Object.freeze({
  id: 'far',
  scope: 'default',
  roots: Object.freeze(['/models/', '/models/csl/', '/models/liveries/']),
  denyPrefixes: Object.freeze([NEAR_ROOT]),
  models: MODEL_ASSETS,
  liveries: LIVERY_MANIFEST,
});

/** 家族底模 URL；家族不存在返回 null（上层走 2D 图标兜底）。 */
export function farModelUrl(family) {
  const asset = FAR_MODULE.models[family];
  return asset ? asset.url : null;
}

/** 家族 + 航司涂装 URL；该家族没这份涂装返回 null。 */
export function farLiveryUrl(family, airline) {
  const list = FAR_MODULE.liveries[family];
  if (!Array.isArray(list) || !airline || !list.includes(airline)) return null;
  return `/models/liveries/${family}/${airline}.glb`;
}

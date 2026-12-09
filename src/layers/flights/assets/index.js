/**
 * 资产模块调度：把「远景」和「近景」两套资产钉成两个互斥模块。
 *
 * 规则（与产品约定一致）：
 *   - 未点击、未跟随 → far 模块（自有轻量机模 + 该套涂装）
 *   - 点击飞机并跟随 → near 模块（FSLTL 机模 + FSLTL-Liveries 涂装）
 *   - 任何跨模块取 URL 的行为都抛错，不允许“借”另一套的模型或涂装。
 */
import {
  FAR_MODULE,
  NEAR_ROOT,
  farModelUrl,
  farLiveryUrl,
} from './farAssets.js';
import {
  NEAR_MODULE,
  nearModelUrl,
  nearLiveryUrl,
  hasNearAssets,
  isNearTierEnabled,
} from './nearAssets.js';

export { FAR_MODULE, NEAR_MODULE, NEAR_ROOT, hasNearAssets };

/** 当前状态该用哪个模块。`following` 为真且 FSLTL 近景总闸放行时才走 near。 */
export function assetModuleFor(state = {}) {
  return state && state.following && isNearTierEnabled()
    ? NEAR_MODULE
    : FAR_MODULE;
}

/**
 * 边界断言：URL 必须属于给定模块。
 * 违反即抛错——这是防止两套资产被悄悄混用的硬闸。
 */
export function assertInModule(mod, url) {
  if (!url) return url;
  if (mod === NEAR_MODULE) {
    if (!url.startsWith(NEAR_ROOT)) {
      throw new Error(`[assets] 近景模块拒绝非 FSLTL 资产：${url}`);
    }
    return url;
  }
  if (mod === FAR_MODULE) {
    if (url.startsWith(NEAR_ROOT)) {
      throw new Error(`[assets] 远景模块拒绝 FSLTL 资产：${url}`);
    }
    return url;
  }
  throw new Error('[assets] 未知资产模块');
}

/**
 * 统一取模型 URL：按状态选模块，再做边界校验。
 * @param {{following?: boolean}} state
 * @param {{family: string, variant?: string}} spec
 */
export function resolveModelUrl(state, spec) {
  const mod = assetModuleFor(state);
  const url =
    mod === NEAR_MODULE
      ? nearModelUrl(spec.family, spec.variant)
      : farModelUrl(spec.family);
  return assertInModule(mod, url);
}

/**
 * 统一取涂装 URL：近景用 FSLTL 涂装，远景用自有涂装；
 * 近景缺该航司涂装返回 null（回退 base），**不回退到远景涂装**。
 */
export function resolveLiveryUrl(state, spec) {
  const mod = assetModuleFor(state);
  const url =
    mod === NEAR_MODULE
      ? nearLiveryUrl(spec.family, spec.airline, spec.registration)
      : farLiveryUrl(spec.family, spec.airline);
  return assertInModule(mod, url);
}

/**
 * Re:Earth Buildings 的独立画质档位与帧率/显存预算。
 *
 * 3D 建筑与底图/地形分开算账：瓦片缓存（cacheBytes）和溢出缓存
 * （maximumCacheOverflowBytes）是 3D Tiles 自己的显存预算，不随底图
 * quality 的 globeSse 或 resolutionScale 改变；帧率预算只作为用户可见
 * 的目标值，不触发任何自动降档。
 */
export const BUILDINGS_TIER_IDS = ['eco', 'balanced', 'detail'];
export const DEFAULT_BUILDINGS_TIER = 'balanced';

const MIB = 1024 * 1024;

const TIER_DEFINITIONS = Object.freeze({
  eco: Object.freeze({
    id: 'eco',
    labelKey: 'Low memory',
    maximumScreenSpaceError: 24,
    cacheMiB: 96,
    overflowMiB: 16,
    cacheBytes: 96 * MIB,
    maximumCacheOverflowBytes: 16 * MIB,
    targetFps: 30,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    labelKey: 'Balanced',
    maximumScreenSpaceError: 16,
    cacheMiB: 256,
    overflowMiB: 64,
    cacheBytes: 256 * MIB,
    maximumCacheOverflowBytes: 64 * MIB,
    targetFps: 45,
  }),
  detail: Object.freeze({
    id: 'detail',
    labelKey: 'Detailed',
    maximumScreenSpaceError: 8,
    cacheMiB: 512,
    overflowMiB: 128,
    cacheBytes: 512 * MIB,
    maximumCacheOverflowBytes: 128 * MIB,
    targetFps: 60,
  }),
});

/** 校验外部传入的档位 id；无效值返回 null。 */
export function normalizeBuildingsTier(tier) {
  return BUILDINGS_TIER_IDS.includes(tier) ? tier : null;
}

/** 取档位定义；未知值回落到默认档。 */
export function getBuildingsTier(tier) {
  return TIER_DEFINITIONS[
    normalizeBuildingsTier(tier) || DEFAULT_BUILDINGS_TIER
  ];
}

/** 供 controller 使用的 Cesium fromUrl 参数。 */
export function buildingsTierRequestOptions(tier) {
  const def = getBuildingsTier(tier);
  return {
    maximumScreenSpaceError: def.maximumScreenSpaceError,
    cacheBytes: def.cacheBytes,
    maximumCacheOverflowBytes: def.maximumCacheOverflowBytes,
  };
}

/** 实测帧率相对档位预算的状态；无有效样本时返回 unknown。 */
export function buildingsFpsStatus(measuredFps, targetFps) {
  if (!Number.isFinite(measuredFps) || measuredFps <= 0) return 'unknown';
  if (!Number.isFinite(targetFps) || targetFps <= 0) return 'unknown';
  return measuredFps >= targetFps ? 'on-target' : 'below-target';
}

/** 单个档位选项的副标题，例如 "SSE 16 · cache 256+64 MiB · target 45 fps"。 */
export function buildingsTierDetail(tier, t = (text) => text) {
  const def = getBuildingsTier(tier);
  return t('SSE {sse} · cache {cache} MiB · target {fps} fps', {
    sse: def.maximumScreenSpaceError,
    cache: `${def.cacheMiB}+${def.overflowMiB}`,
    fps: def.targetFps,
  });
}

/**
 * 面板可见的预算行：显存预算 + 目标帧率 +（有样本时）实测帧率。
 * 不负责翻译 t 本身，调用方传入 i18n 的 t。
 */
export function summarizeBuildingsBudget(
  tier,
  { measuredFps = null, t = (text) => text } = {},
) {
  const def = getBuildingsTier(tier);
  const base = t('Cache {cache} MiB · target ≥ {fps} fps', {
    cache: `${def.cacheMiB}+${def.overflowMiB}`,
    fps: def.targetFps,
  });
  const status = buildingsFpsStatus(measuredFps, def.targetFps);
  if (status === 'unknown') {
    return `${base} · ${t('measuring fps…')}`;
  }
  return `${base} · ${t('measured {fps} fps ({status})', {
    fps: Math.round(measuredFps),
    status: status === 'on-target' ? t('on target') : t('below target'),
  })}`;
}

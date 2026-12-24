/**
 * 启动参数与 GPU/坐标框架策略（纯函数，便于启动集成测试）。
 *
 * 重要约束：画质档位只来自启动探测与显式 `?gpu=` 覆盖；不读取历史
 * `gev:gpu-tier` 自动降档结果，也不在运行时按 FPS 自动降档。
 */
export const BOOT_GPU_TIERS = ['low', 'medium', 'high'];

export function resolveBootGpuTier({ search = '', profile = {} } = {}) {
  const params = new URLSearchParams(search || '');
  const gpuParam = params.get('gpu');
  const gpuOverride = BOOT_GPU_TIERS.includes(gpuParam) ? gpuParam : null;
  const isRtx3060 = /RTX\s*3060/i.test(profile?.name || '');
  const gpuTier = gpuOverride || (isRtx3060 ? 'high' : profile?.tier);
  return { gpuOverride, isRtx3060, gpuTier };
}

export function resolveBootGcjMode({ search = '', storage } = {}) {
  const params = new URLSearchParams(search || '');
  if (params.get('gcj') === '1') return true;
  let target = storage;
  if (target === undefined) {
    try {
      target = globalThis.localStorage;
    } catch {
      target = null;
    }
  }
  try {
    return target?.getItem?.('gev:gcj') === '1';
  } catch {
    return false;
  }
}

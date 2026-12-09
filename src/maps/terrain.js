/**
 * 地形服务地址解析（纯函数，不依赖 Cesium，方便单测）。
 *
 * 三种模式：
 *   - `off`    默认椭球，无起伏，最省流量；
 *   - `reearth` Re:Earth Terrain（quantized-mesh-1.0 / TMS / EPSG:4326，免 key，
 *               全球 30m Copernicus GLO-30），端点见 REEARTH_TERRAIN_URL；
 *   - `local`  本地自建切片（mago-3d-terrainer 从 OpenTopography COP30 切出的福州框，
 *               放在 public/terrain/fuzhou-cop30，仅覆盖 25.70–26.30N / 119.20–120.00E）。
 *
 * 优先级（高 → 低）：URL 参数 > localStorage 记住的选择 > VITE_TERRAIN_URL > 内置 Re:Earth。
 * `VITE_TERRAIN_URL` 可以是一个任意兼容服务的地址，此时模式记为 `custom`。
 *
 * 官方 provider 用法见
 * https://cesium.com/learn/cesiumjs/ref-doc/CesiumTerrainProvider.html
 */
export const REEARTH_TERRAIN_URL =
  'https://terrain.reearth.land/cesium-mesh/ellipsoid';

/** 本地切片根地址（末尾斜杠：Cesium 以它为 base 拼 `layer.json`）。 */
export const LOCAL_TERRAIN_URL = '/terrain/fuzhou-cop30/';

/** 可选模式；`custom` 只由 VITE_TERRAIN_URL 产生，不进设置面板。 */
export const TERRAIN_MODES = ['off', 'reearth', 'local'];

/** 设置面板记住的选择（与底图模式的 `gev:` 前缀保持一致）。 */
export const TERRAIN_MODE_STORAGE_KEY = 'gev:terrain-mode';

/** `?terrain=` 里代表本地切片的取值。 */
const LOCAL_FLAGS = new Set(['local', 'fuzhou', 'offline']);

/** `?terrain=` 里显式指回 Re:Earth 的取值。 */
const REMOTE_FLAGS = new Set(['reearth', 'remote', 'online']);

/** 模式 → 地址；`off` 没有地址。 */
export function terrainUrlForMode(mode) {
  if (mode === 'local') return LOCAL_TERRAIN_URL;
  if (mode === 'reearth') return REEARTH_TERRAIN_URL;
  return null;
}

function normalizeStoredMode(stored) {
  return TERRAIN_MODES.includes(stored) ? stored : null;
}

function storageOf(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

/** 读取记住的地形模式；隐私模式/坏值返回 null。 */
export function readStoredTerrainMode(storage) {
  const target = storageOf(storage);
  if (!target) return null;
  try {
    return normalizeStoredMode(target.getItem(TERRAIN_MODE_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** 记住地形模式；写入失败静默（内存状态仍然生效）。 */
export function writeStoredTerrainMode(mode, storage) {
  const target = storageOf(storage);
  if (!target) return false;
  const normalized = normalizeStoredMode(mode);
  if (!normalized) return false;
  try {
    target.setItem(TERRAIN_MODE_STORAGE_KEY, normalized);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析初始地形选择。优先级：
 *   1. `?terrain=off` / `?terrain=0` / `?terrain=false` → off；
 *   2. `?terrain=local|fuzhou|offline` → local；
 *   3. `?terrain=reearth|remote|online` → reearth；
 *   4. 记住的模式（localStorage）；
 *   5. `VITE_TERRAIN_URL`：空字符串 → off；等于两个内置地址 → 对应模式；其他 → custom；
 *   6. 默认 reearth。
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {string} [search]
 * @param {string|null} [stored] 已读出的模式（由调用方传入，便于单测）
 * @returns {{mode: 'off'|'reearth'|'local'|'custom', url: string|null}}
 */
export function resolveTerrainSelection(
  env = import.meta.env,
  search = globalThis.location?.search || '',
  stored = null,
) {
  const params = new URLSearchParams(search);
  const flag = String(params.get('terrain') ?? '').toLowerCase();
  if (flag === 'off' || flag === '0' || flag === 'false') {
    return { mode: 'off', url: null };
  }
  if (LOCAL_FLAGS.has(flag)) return { mode: 'local', url: LOCAL_TERRAIN_URL };
  if (REMOTE_FLAGS.has(flag)) {
    return { mode: 'reearth', url: REEARTH_TERRAIN_URL };
  }

  const remembered = normalizeStoredMode(stored);
  if (remembered) {
    return { mode: remembered, url: terrainUrlForMode(remembered) };
  }

  const raw = env?.VITE_TERRAIN_URL;
  if (raw === undefined || raw === null) {
    return { mode: 'reearth', url: REEARTH_TERRAIN_URL };
  }
  const value = String(raw).trim();
  if (!value) return { mode: 'off', url: null };
  if (value === LOCAL_TERRAIN_URL) {
    return { mode: 'local', url: LOCAL_TERRAIN_URL };
  }
  if (value === REEARTH_TERRAIN_URL) {
    return { mode: 'reearth', url: REEARTH_TERRAIN_URL };
  }
  return { mode: 'custom', url: value };
}

/**
 * 兼容旧调用的薄封装：只返回地址，不返回模式。
 * @param {Record<string, string|undefined>} [env]
 * @param {string} [search]
 * @returns {string|null}
 */
export function resolveTerrainUrl(
  env = import.meta.env,
  search = globalThis.location?.search || '',
) {
  return resolveTerrainSelection(env, search).url;
}

/**
 * Re:Earth Buildings 3D 建筑层偏好持久化（与地形/底图共用 `gev:` 前缀）。
 *
 * 默认不写入任何值，保持“首屏零请求、默认关闭”。只有用户在设置面板
 * 显式开关过，才会记住选择；`readStoredCityBuildingsEnabled()` 在值缺失
 * 或非法时返回 `null`，调用方据此保持默认关闭。
 */
import { normalizeBuildingsTier } from '../quality/buildingsBudget.js';

export const CITY_BUILDINGS_ENABLED_STORAGE_KEY = 'gev:city-buildings-enabled';
export const CITY_BUILDINGS_TIER_STORAGE_KEY = 'gev:city-buildings-tier';

function storageOf(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

/** 读取记住的 3D 建筑开关；未设置/坏值返回 null。 */
export function readStoredCityBuildingsEnabled(storage) {
  const target = storageOf(storage);
  if (!target) return null;
  try {
    const raw = target.getItem(CITY_BUILDINGS_ENABLED_STORAGE_KEY);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

/** 记住 3D 建筑开关；写入失败静默（内存状态仍然生效）。 */
export function writeStoredCityBuildingsEnabled(enabled, storage) {
  const target = storageOf(storage);
  if (!target) return false;
  try {
    target.setItem(CITY_BUILDINGS_ENABLED_STORAGE_KEY, enabled ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}

/** 清除记住的开关，回到默认关闭（恢复默认设置时使用）。 */
export function clearStoredCityBuildingsEnabled(storage) {
  const target = storageOf(storage);
  if (!target) return false;
  try {
    target.removeItem(CITY_BUILDINGS_ENABLED_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** 读取记住的 3D 建筑画质档位；未设置/坏值返回 null。 */
export function readStoredCityBuildingsTier(storage) {
  const target = storageOf(storage);
  if (!target) return null;
  try {
    return normalizeBuildingsTier(
      target.getItem(CITY_BUILDINGS_TIER_STORAGE_KEY),
    );
  } catch {
    return null;
  }
}

/** 记住 3D 建筑画质档位；非法档位或写入失败返回 false。 */
export function writeStoredCityBuildingsTier(tier, storage) {
  const normalized = normalizeBuildingsTier(tier);
  const target = storageOf(storage);
  if (!normalized || !target) return false;
  try {
    target.setItem(CITY_BUILDINGS_TIER_STORAGE_KEY, normalized);
    return true;
  } catch {
    return false;
  }
}

/** 清除记住的画质档位，回到默认均衡档（恢复默认设置时使用）。 */
export function clearStoredCityBuildingsTier(storage) {
  const target = storageOf(storage);
  if (!target) return false;
  try {
    target.removeItem(CITY_BUILDINGS_TIER_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

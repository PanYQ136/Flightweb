/**
 * 命令坞搜索的本地持久化与距离计算。
 *
 * 独立成模块，避免主文件同时承担 DOM、网络、存储和几何计算。
 */

export const RECENT_KEY = 'gev:search-recent';
export const FAVORITES_KEY = 'gev:search-favorites';
export const MAX_SAVED = 10;
export const SAVED_FAVORITES = 50;

export function readSaved(key, max = MAX_SAVED) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && /^[0-9a-f]{6}$/.test(item.icao24))
      .slice(0, max);
  } catch {
    return [];
  }
}

export function writeSaved(key, rows, max = MAX_SAVED) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(rows.slice(0, max)));
  } catch {
    /* 隐私模式忽略持久化 */
  }
}

export function distanceKm(a, b) {
  if (!a || !b || !Number.isFinite(a.lat) || !Number.isFinite(a.lon))
    return null;
  if (!Number.isFinite(b.lat) || !Number.isFinite(b.lon)) return null;
  const toRad = (v) => (v * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(x)));
}

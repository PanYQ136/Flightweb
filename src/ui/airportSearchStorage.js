/**
 * 机场搜索的本地收藏/最近记录与附近排序。
 *
 * 机场索引由 OurAirports 生成，坐标系与 Cesium 图层一致；这里不碰 DOM，
 * 便于在 node:test 中直接验证最近机场的半径、排序和截断行为。
 */
import { greatCircleKm, isGeoPoint } from '../geo/distance.js';

export const AIRPORT_RECENT_KEY = 'gev:airport-search-recent';
export const AIRPORT_FAVORITES_KEY = 'gev:airport-search-favorites';
export const AIRPORT_RECENT_MAX = 10;
export const AIRPORT_FAVORITES_MAX = 50;
export const AIRPORT_NEARBY_RADIUS_KM = 300;
export const AIRPORT_NEARBY_LIMIT = 12;

const AIRPORT_ICAO_RE = /^[A-Z0-9]{4}$/;

/** 只保留机场索引里可渲染的字段，避免把 DOM/运行时对象写进 localStorage。 */
export function toSavedAirport(airport) {
  const icao = String(airport?.icao || '').toUpperCase();
  if (!AIRPORT_ICAO_RE.test(icao) || !isGeoPoint(airport)) return null;
  return {
    icao,
    iata: airport.iata || null,
    name: airport.name || icao,
    municipality: airport.municipality || null,
    country: airport.country || null,
    type: airport.type || 'medium_airport',
    lat: airport.lat,
    lon: airport.lon,
  };
}

function normalizeRows(rows, max) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const airport = toSavedAirport(row);
    if (!airport || seen.has(airport.icao)) continue;
    seen.add(airport.icao);
    out.push(airport);
    if (out.length >= max) break;
  }
  return out;
}

export function readAirportSaved(key, max = AIRPORT_RECENT_MAX) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return normalizeRows(JSON.parse(raw || '[]'), max);
  } catch {
    return [];
  }
}

export function writeAirportSaved(key, rows, max = AIRPORT_RECENT_MAX) {
  try {
    globalThis.localStorage?.setItem(
      key,
      JSON.stringify(normalizeRows(rows, max)),
    );
  } catch {
    /* 隐私模式忽略持久化 */
  }
}

/**
 * 以镜头中心为圆心返回由近到远的机场；半径外与坐标损坏的条目直接丢弃，
 * 避免把“附近”变成全球排序。
 *
 * @param {Array<object>} airports
 * @param {{lat:number, lon:number}|null} center
 * @param {{radiusKm?:number, limit?:number}} [options]
 * @returns {Array<object>}
 */
export function nearbyAirports(
  airports,
  center,
  { radiusKm = AIRPORT_NEARBY_RADIUS_KM, limit = AIRPORT_NEARBY_LIMIT } = {},
) {
  if (!isGeoPoint(center) || !Array.isArray(airports)) return [];
  const radius = Number.isFinite(radiusKm) && radiusKm > 0 ? radiusKm : 300;
  const cap =
    Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), AIRPORT_NEARBY_LIMIT)
      : AIRPORT_NEARBY_LIMIT;
  return airports
    .filter((airport) => isGeoPoint(airport))
    .map((airport) => ({
      ...airport,
      distanceKm: greatCircleKm(center, airport),
    }))
    .filter((airport) => Number.isFinite(airport.distanceKm))
    .filter((airport) => airport.distanceKm <= radius)
    .sort(
      (a, b) =>
        a.distanceKm - b.distanceKm ||
        String(a.icao).localeCompare(String(b.icao)),
    )
    .slice(0, cap);
}

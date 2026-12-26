/**
 * 底栏搜索面板的纯模型逻辑：收藏/最近记录的序列化、快照回填、筛选与距离计算。
 * 不访问 DOM；`commandDock.js` 负责状态与渲染。
 */
import * as Cesium from 'cesium';
import { distanceKm } from './commandDockStorage.js';

export function savedFlightFromHit(hit) {
  return {
    icao24: String(hit.icao24 || '').toLowerCase(),
    callsign: hit.callsign || null,
    registration: hit.registration || null,
    airline: hit.airline || null,
    routeOrigin: hit.routeOrigin || hit.origin || null,
    routeDestination: hit.routeDestination || hit.destination || null,
    altitudeM: Number.isFinite(hit.altitudeM) ? hit.altitudeM : null,
    savedAt: Date.now(),
  };
}

export function resolveSavedFlight(entry, flights) {
  const hit =
    flights.findCandidates?.(entry.icao24, { limit: 1 })?.[0] ??
    flights.findByQuery?.(entry.icao24);
  if (hit) {
    return {
      ...hit,
      callsign: hit.callsign || entry.callsign,
      registration: hit.registration || entry.registration,
      airline: hit.airline || entry.airline,
      routeOrigin: hit.routeOrigin || entry.routeOrigin,
      routeDestination: hit.routeDestination || entry.routeDestination,
      saved: true,
    };
  }
  return {
    ...entry,
    icao24: entry.icao24,
    altitudeM: entry.altitudeM,
    onGround: false,
    saved: true,
    unavailable: true,
  };
}

export function passesSearchFilter(hit, filter) {
  if (filter === 'air') return !hit.onGround;
  if (filter === 'ground') return Boolean(hit.onGround);
  if (filter === 'emergency') return Boolean(hit.emergency);
  return true;
}

export function cameraPointForViewer(viewer) {
  const carto = viewer?.camera?.positionCartographic;
  if (!carto) return null;
  const lat = Cesium.Math.toDegrees(carto.latitude);
  const lon = Cesium.Math.toDegrees(carto.longitude);
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

export function distanceToHitFromViewer(hit, viewer) {
  const center = cameraPointForViewer(viewer);
  if (
    !center ||
    !Number.isFinite(hit.latitude) ||
    !Number.isFinite(hit.longitude)
  )
    return null;
  return distanceKm(center, { lat: hit.latitude, lon: hit.longitude });
}

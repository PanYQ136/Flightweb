// @ts-check
/**
 * Pure airport framing math for the Cesium camera.
 *
 * The detail card opens with ground geometry that already contains runway and
 * pavement rings. Fitting a sphere around those rings keeps the whole airport
 * in frame instead of parking the camera 220 m over the reference point.
 */

const METERS_PER_DEG_LAT = 111_320;
const MIN_RADIUS_M = 350;
const MAX_RADIUS_M = 9_000;
const BOUNDS_PADDING_M = 240;

export const AIRPORT_CAMERA_PITCH_DEG = -55;
export const AIRPORT_CAMERA_MIN_RANGE_M = 1_200;
export const AIRPORT_CAMERA_MAX_RANGE_M = 24_000;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function validPoint(point) {
  if (!Array.isArray(point) || point.length < 2) return null;
  const lon = Number(point[0]);
  const lat = Number(point[1]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return { lon, lat };
}

function collectGroundPoints(ground) {
  const points = [];
  for (const runway of Array.isArray(ground?.runways) ? ground.runways : []) {
    const ring = Array.isArray(runway?.polygon) ? runway.polygon : [];
    for (const item of ring) {
      const point = validPoint(item);
      if (point) points.push(point);
    }
  }
  for (const pavement of Array.isArray(ground?.pavements)
    ? ground.pavements
    : []) {
    const ring = Array.isArray(pavement?.points) ? pavement.points : [];
    for (const item of ring) {
      const point = validPoint(item);
      if (point) points.push(point);
    }
  }
  return points;
}

/**
 * Fit a horizontal circle around all runway/pavement vertices.
 * @returns {{lat:number, lon:number, radiusM:number}|null}
 */
export function airportBoundsFromGround(ground) {
  const points = collectGroundPoints(ground);
  if (!points.length) return null;

  let minLat = points[0].lat;
  let maxLat = points[0].lat;
  let minLon = points[0].lon;
  let maxLon = points[0].lon;
  for (const point of points) {
    if (point.lat < minLat) minLat = point.lat;
    if (point.lat > maxLat) maxLat = point.lat;
    if (point.lon < minLon) minLon = point.lon;
    if (point.lon > maxLon) maxLon = point.lon;
  }

  const lat = (minLat + maxLat) / 2;
  const lon = (minLon + maxLon) / 2;
  const cosLat = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  let maxDistance = 0;
  for (const point of points) {
    const east = (point.lon - lon) * METERS_PER_DEG_LAT * cosLat;
    const north = (point.lat - lat) * METERS_PER_DEG_LAT;
    maxDistance = Math.max(maxDistance, Math.hypot(east, north));
  }

  return {
    lat,
    lon,
    radiusM: clamp(maxDistance + BOUNDS_PADDING_M, MIN_RADIUS_M, MAX_RADIUS_M),
  };
}

/** Broad fallback when the ground pack is unavailable or still loading. */
export function airportFallbackBounds(airport = {}) {
  const lat = Number(airport.lat);
  const lon = Number(airport.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const runways = Number(airport.runways);
  const radiusM =
    runways >= 4 ? 2_400 : runways >= 2 ? 1_700 : runways >= 1 ? 1_100 : 900;
  return { lat, lon, radiusM };
}

/**
 * Camera range that fits a sphere of `radiusM` in the vertical field of view.
 * Padding prevents runways from touching the viewport edges.
 */
export function airportCameraRange(radiusM, fovDeg = 60, padding = 1.18) {
  const radius = clamp(Number(radiusM) || 0, MIN_RADIUS_M, MAX_RADIUS_M);
  const fov = clamp(Number(fovDeg) || 60, 30, 85);
  const pad = clamp(Number(padding) || 1.18, 1, 1.5);
  return clamp(
    (radius / Math.tan((fov * Math.PI) / 360)) * pad,
    AIRPORT_CAMERA_MIN_RANGE_M,
    AIRPORT_CAMERA_MAX_RANGE_M,
  );
}

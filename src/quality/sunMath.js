/**
 * Solar geometry helpers used by the automatic sun clock.
 *
 * Cesium itself computes the rendered sun position from the viewer clock's
 * absolute UTC instant; these helpers are deliberately independent of WebGL
 * and only answer two questions for the UI/shadow policy:
 *
 *   1. how high is the sun above the camera focus point now?
 *   2. how much shadow-map range is useful at the current camera altitude?
 *
 * The elevation formula is the NOAA/Meeus solar-position approximation. It
 * is accurate to roughly one degree over normal latitudes/dates, which is
 * enough for a daylight/night shadow threshold; Cesium remains the source of
 * truth for the actual light direction.
 */

const RADIANS = Math.PI / 180;
const DAY_MS = 86_400_000;

/** Sun elevation at/below which shadows are suspended (civil twilight). */
export const NIGHT_SHADOW_ELEVATION_DEG = -2;

/** Above this camera altitude a per-pixel shadow map is not useful. */
export const MAX_SHADOW_ALTITUDE_METERS = 100_000;

function utcDayOfYear(date) {
  const year = date.getUTCFullYear();
  const start = Date.UTC(year, 0, 1);
  return Math.floor((date.getTime() - start) / DAY_MS) + 1;
}

function utcHours(date) {
  return (
    date.getUTCHours() +
    date.getUTCMinutes() / 60 +
    date.getUTCSeconds() / 3600 +
    date.getUTCMilliseconds() / 3_600_000
  );
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Approximate solar elevation in degrees for an absolute instant and a
 * WGS84 longitude/latitude in degrees. Longitude is east-positive.
 */
export function solarElevationDeg(date, latitudeDeg, longitudeDeg) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return NaN;
  const latitude = Number(latitudeDeg);
  const longitude = Number(longitudeDeg);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return NaN;

  const day = utcDayOfYear(date);
  const hours = utcHours(date);
  const gamma = ((2 * Math.PI) / 365) * (day - 1 + (hours - 12) / 24);

  // Equation of time, minutes.
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));

  // Solar declination, radians.
  const declination =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  // True solar time in minutes; 4 minutes per degree of longitude.
  const trueSolarMinutes = hours * 60 + eqTime + 4 * longitude;
  const hourAngleDeg = ((trueSolarMinutes / 4 - 180 + 540) % 360) - 180;
  const hourAngle = hourAngleDeg * RADIANS;
  const latitudeRad = latitude * RADIANS;

  const cosZenith =
    Math.sin(latitudeRad) * Math.sin(declination) +
    Math.cos(latitudeRad) * Math.cos(declination) * Math.cos(hourAngle);
  const zenith = Math.acos(clamp(cosZenith, -1, 1));
  return 90 - zenith / RADIANS;
}

/**
 * Mean solar-clock hour (0–24) at a longitude, from the same UTC instant.
 * This intentionally omits equation-of-time and civil timezone rules: it is
 * the continuous "local solar time" used for a readable clock, not a
 * replacement for the browser's civil timezone database.
 */
export function meanSolarTimeHours(date, longitudeDeg) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return NaN;
  const longitude = Number(longitudeDeg);
  if (!Number.isFinite(longitude)) return NaN;
  return (utcHours(date) + longitude / 15 + 24) % 24;
}

/**
 * Decide whether the shadow-map depth pass should run.
 *
 * `terrainLighting` is required because shadows on an unlit globe are a
 * visually contradictory state; `shadowsEnabled` remains the user's preference
 * and is never overwritten by this policy.
 */
export function shadowPolicy({
  shadowsEnabled,
  terrainLighting,
  sunElevationDeg: elevation,
  cameraHeightMeters,
} = {}) {
  if (!shadowsEnabled) return { enabled: false, reason: 'disabled' };
  if (!terrainLighting) return { enabled: false, reason: 'terrain-light-off' };
  if (!Number.isFinite(elevation)) {
    return { enabled: false, reason: 'solar-data-unavailable' };
  }
  if (elevation < NIGHT_SHADOW_ELEVATION_DEG) {
    return { enabled: false, reason: 'night' };
  }
  const height = Number(cameraHeightMeters);
  if (!Number.isFinite(height) || height > MAX_SHADOW_ALTITUDE_METERS) {
    return { enabled: false, reason: 'too-high' };
  }
  return { enabled: true, reason: 'daylight' };
}

/**
 * Keep the shadow-map range proportional to what the camera can actually
 * resolve. An airport close-up gets 8 km; a regional view gets 30 km; a global
 * view keeps the user's configured range (the policy above usually turns the
 * depth pass off at that altitude anyway).
 */
export function dynamicShadowDistance(
  configuredMaximumDistance,
  cameraHeightMeters,
) {
  const configured = Number(configuredMaximumDistance);
  const height = Number(cameraHeightMeters);
  if (!Number.isFinite(configured)) return 50_000;
  if (!Number.isFinite(height)) return configured;
  if (height <= 5_000) return Math.min(configured, 8_000);
  if (height <= 50_000) return Math.min(configured, 30_000);
  return configured;
}

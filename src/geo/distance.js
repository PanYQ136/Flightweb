// @ts-check
/**
 * Single source for geographic point-to-point distance.
 *
 * Two implementations live here, deliberately distinct:
 *  - {@link greatCircleKm} / {@link isGeoPoint}: the EXACT spherical haversine
 *    (IUGG mean radius). Use for route plausibility and any threshold whose
 *    correctness matters at global scale.
 *  - {@link approxDistanceKm}: a cheap local equirectangular approximation for
 *    viewer-proximity gates only. Its error bound is documented on the function;
 *    never substitute it for the exact form (or vice versa) at a call site —
 *    each caller keeps the precision semantics it had before the merge.
 *
 * `src/geoDistance.js` and `src/geo/approxDistance.js` remain as thin
 * re-exports so existing import paths keep working.
 *
 * @typedef {{lat: number, lon: number}} GeoPoint
 */

/** IUGG mean spherical Earth radius, in kilometres. */
export const EARTH_RADIUS_KM = 6371.0088;

const DEGREES_TO_RADIANS = Math.PI / 180;

/**
 * Whether a value is a canonical, finite WGS84-style point in degrees.
 * Longitudes are not implicitly wrapped because an out-of-range value usually
 * indicates a broken coordinate contract at the caller.
 *
 * @param {*} point
 * @returns {point is GeoPoint}
 */
export function isGeoPoint(point) {
  return (
    Number.isFinite(point?.lat) &&
    point.lat >= -90 &&
    point.lat <= 90 &&
    Number.isFinite(point?.lon) &&
    point.lon >= -180 &&
    point.lon <= 180
  );
}

/**
 * EXACT great-circle distance in kilometres between two `{ lat, lon }` points
 * (spherical haversine, IUGG mean radius).
 *
 * `{ lat, lon }` is the canonical shared coordinate representation. Invalid,
 * missing, non-finite, or out-of-range coordinates return `Infinity`, which
 * keeps invalid points out of threshold and nearest-neighbour selections.
 *
 * @param {GeoPoint} from
 * @param {GeoPoint} to
 * @returns {number}
 */
export function greatCircleKm(from, to) {
  if (!isGeoPoint(from) || !isGeoPoint(to)) return Number.POSITIVE_INFINITY;

  const latitude1 = from.lat * DEGREES_TO_RADIANS;
  const latitude2 = to.lat * DEGREES_TO_RADIANS;
  const latitudeDelta = (to.lat - from.lat) * DEGREES_TO_RADIANS;
  const longitudeDelta = (to.lon - from.lon) * DEGREES_TO_RADIANS;
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(latitude1) *
      Math.cos(latitude2) *
      Math.sin(longitudeDelta / 2) ** 2;
  const bounded = Math.min(1, Math.max(0, haversine));
  return (
    2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(bounded), Math.sqrt(1 - bounded))
  );
}

/**
 * APPROXIMATE local equirectangular distance in km, for viewer-proximity gates.
 * Takes the short way round, so points either side of 180° stay close.
 *
 * Error bound (vs {@link greatCircleKm}): the 111.32 km/deg scale matches the
 * WGS84 EQUATORIAL radius, ~0.11% above the mean-radius scale the exact form
 * uses, so short spans read ~0.1% long. On top of that, the equirectangular
 * chord understates the arc: relative error grows with span and latitude
 * (roughly (span/R)²/6 for the arc-vs-chord part, plus the cos(mid-lat)
 * longitude approximation). At viewer-proximity spans (a few hundred km) the
 * total stays well under ~1%; it is NOT suitable for global-scale thresholds.
 * Invalid/non-finite inputs yield NaN, exactly as the former standalone copy.
 *
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number}
 */
export function approxDistanceKm(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * 111.32;
  let dLonDeg = lon2 - lon1;
  dLonDeg -= 360 * Math.round(dLonDeg / 360);
  const dLon =
    dLonDeg * 111.32 * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

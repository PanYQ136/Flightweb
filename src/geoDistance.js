/**
 * Compatibility re-export. The canonical implementation now lives in
 * `src/geo/distance.js` (exact haversine + explicitly-named approximation);
 * this path is kept so existing importers are unchanged.
 *
 * @typedef {import('./geo/distance.js').GeoPoint} GeoPoint
 */
export { EARTH_RADIUS_KM, isGeoPoint, greatCircleKm } from './geo/distance.js';

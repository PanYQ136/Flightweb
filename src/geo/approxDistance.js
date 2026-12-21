// @ts-check
/**
 * Compatibility re-export. The canonical approximation (with its error bound)
 * now lives in `src/geo/distance.js`; this path is kept so existing importers
 * are unchanged.
 */
export { approxDistanceKm } from './distance.js';

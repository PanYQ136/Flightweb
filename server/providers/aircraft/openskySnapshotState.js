/**
 * OpenSky snapshot shared state: the view-keyed response cache and the
 * single-flight in-progress refresh map.
 */
import { createOpenSkyViewCache } from './openskyView.js';

/** @type {ReturnType<typeof createOpenSkyViewCache>} */
const cache = createOpenSkyViewCache();
/** @type {Map<string, Promise<unknown>>} */
const inFlight = new Map();

export const openSkySnapshotState = {
  cache,
  inFlight,
};

/**
 * Query methods for the flight layer. Extracted from queries.js (P2-1); the
 * factory keeps the same closure dependencies passed by createQueries().
 *
 * R27: split into params / tracking / read sub-modules and assemble here so the
 * public methods object shape and dependencies stay unchanged.
 */
import { createQueryParamsMethods } from './queriesParams.js';
import { createQueryTrackingMethods } from './queriesTracking.js';
import { createQueryReadMethods } from './queriesRead.js';

const RESERVED_KEYS = new Set([
  'id',
  'name',
  'icon',
  'source',
  'updateInterval',
  '_clearDisplayFloorStateForTest',
]);

function assertNoDuplicateMethodKeys(groups) {
  const seen = new Map();
  for (const [groupName, group] of Object.entries(groups)) {
    for (const key of Object.keys(group)) {
      if (RESERVED_KEYS.has(key)) {
        throw new Error(
          `[queriesMethods] ${groupName}.${key} collides with a reserved key`,
        );
      }
      const previous = seen.get(key);
      if (previous) {
        throw new Error(
          `[queriesMethods] duplicate method "${key}" in ${previous} and ${groupName}`,
        );
      }
      seen.set(key, groupName);
    }
  }
}

export function createQueryMethods(deps) {
  const { flightState, parts, inventoryQueries, mapAnalystRecord } = deps;
  const shared = { lastPickResult: null, displayFloorState: null };

  const paramsMethods = createQueryParamsMethods({ ...deps, shared });
  const trackingMethods = createQueryTrackingMethods({ ...deps, shared });
  const readMethods = createQueryReadMethods({ ...deps, shared });

  assertNoDuplicateMethodKeys({
    params: paramsMethods,
    tracking: trackingMethods,
    read: readMethods,
  });

  return {
    ...inventoryQueries,
    mapAnalystRecord,

    id: 'flights',

    name: 'Live Flights',

    icon: '✈️',

    // Getter, not a snapshot: `setSource()` can swap the feed's label after this
    // object is built (facade.js exposes `source` the same way), and the layer
    // registry reads `source` long after construction.
    get source() {
      return flightState.store.feed._lastSource;
    },

    // Browser-harness seam: isolates synthetic display-floor scenarios without
    // changing any production lifecycle or cache policy.
    _clearDisplayFloorStateForTest:
      parts.testing._clearDisplayFloorStateForTest,

    /** @type {number} Polling interval (ms) between update() calls */
    updateInterval: 30000,

    ...paramsMethods,
    ...trackingMethods,
    ...readMethods,
  };
}

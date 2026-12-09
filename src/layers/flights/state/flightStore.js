import { FlightRecords } from '../records.js';
import { createFlightFeed } from '../ingestion.js';

/**
 * FlightStore owns the data side of the layer:
 * - the feed's source/health/backoff fields;
 * - the per-aircraft metadata map and bounded missing-poll retention.
 *
 * It deliberately has no Cesium import. Rendering and tracking may read the
 * records/feed through this owner, but must not create a second copy.
 */
export function createFlightStore({ source, services }) {
  const feed = createFlightFeed(source);
  const records = new FlightRecords({
    geoidHeight: services.terrain.geoid.geoidHeight,
    cachedGroundFloor: services.terrain.groundFloor.cachedGroundFloor,
    floorAltitudeM: services.terrain.groundFloor.floorAltitudeM,
  });

  return {
    feed,
    records,

    /** Current source label (used by the facade before the first poll). */
    get source() {
      return feed._lastSource;
    },

    /** A compact health view for queries and diagnostics. */
    health() {
      const retryInSec = feed._retryAt
        ? Math.max(0, Math.ceil((feed._retryAt - Date.now()) / 1000))
        : 0;
      return {
        count: feed._count,
        lastUpdate: feed._lastUpdate,
        stale: feed._backoff,
        error: feed._lastError,
        status: feed._lastStatus,
        retryInSec,
        source: feed._lastSource,
        coverage: feed._lastCoverage,
        mode: feed._lastMode ?? null,
      };
    },

    clearRecords() {
      records.data.clear();
      records.missingPolls.clear();
      records.staleVisual.clear();
      // Per-aircraft geoid undulation cache: keyed by icao24, so leaving it
      // behind keeps one Map entry per aircraft ever seen across clear/destroy
      // cycles (the reason data/missingPolls are cleared here in the first place).
      records.geoidNCache.clear();
    },
  };
}

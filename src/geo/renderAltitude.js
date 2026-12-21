// @ts-check
// src/geo/renderAltitude.js — pure priority-chain helper for aircraft render
// altitude (docs/plans/2026-07-05-entity-height-datum-fix.md Task 6).
//
// The globe needs ELLIPSOIDAL height (h = H + N). OpenSky's `geo_altitude`
// (state-vector index 13) is already WGS84 geometric/ellipsoidal — the
// correct value to hand `Cartesian3.fromDegrees(lon, lat, h)` verbatim.
// `baro_altitude` (index 7) is barometric/MSL-referenced (and, unlike a true
// GPS-derived geo_altitude, also carries non-standard-pressure QNH error) —
// it is only a VISUAL FALLBACK when geo_altitude is missing, corrected by
// adding the local geoid undulation N (src/geo/geoid.js) so it at least
// lands close to the ellipsoid instead of sinking into high-elevation
// terrain. This module makes NO claim that baro+N is geometrically exact.
//
// Kept as a small standalone module (rather than inlined in flights.js) so
// it can be unit-tested in isolation and reused verbatim by sibling layers.

/**
 * Metres-to-feet conversion factor (truncated imperial conversion, as used by
 * the flight-level display).
 */
const M_TO_FT = 3.28084;

/**
 * Format an altitude in metres as an aviation flight level (hundreds of
 * feet), zero-padded to three digits. Returns '' for missing/zero/negative
 * altitude so the label gracefully degrades to id-only.
 *
 * @param {number} altitudeMeters - Altitude above sea level in metres.
 * @returns {string} e.g. 'FL340', or '' when not applicable.
 */
export function formatFlightLevel(altitudeMeters) {
  if (!Number.isFinite(altitudeMeters) || altitudeMeters <= 0) return '';
  const fl = Math.round((altitudeMeters * M_TO_FT) / 100);
  return 'FL' + String(fl).padStart(3, '0');
}

/**
 * @param {object} params
 * @param {number|null|undefined} params.geoAltM - OpenSky geo_altitude (m, WGS84 ellipsoidal), if reported.
 * @param {number|null|undefined} params.baroAltM - Barometric/MSL altitude (m), if reported.
 * @param {boolean} params.onGround - OpenSky on_ground flag.
 * @param {number|null|undefined} params.surfaceM - Cached ellipsoidal ground height at this lat/lon (Task 3's cachedEllipsoidalGround), if warm.
 * @param {number|null|undefined} [params.geoidN] - Geoid undulation N (m) at this lat/lon; treated as 0 when absent.
 * @returns {number|null} Ellipsoidal render height in metres, or `null` (sentinel) when
 *   none of the above are usable — the caller applies its OWN existing sticky/default
 *   fallback (this helper never invents one, so it can't drift from the caller's policy).
 */
export function pickRenderAltitudeM({
  geoAltM,
  baroAltM,
  onGround,
  surfaceM,
  geoidN,
}) {
  if (onGround && Number.isFinite(surfaceM)) {
    return surfaceM;
  }
  if (Number.isFinite(geoAltM)) {
    return geoAltM;
  }
  if (Number.isFinite(baroAltM)) {
    return baroAltM + (Number.isFinite(geoidN) ? geoidN : 0);
  }
  return null;
}

/**
 * Last-resort ground prior for a grounded contact whose floor cells are all
 * cold and which reports NO altitude at all.
 *
 * The geoid is a crude stand-in: at a sea-level field it is the local ground to
 * within metres, at an inland field it is tens of metres BELOW the rendered
 * mesh. It earns its place only for a contact nothing else can describe — a
 * first sighting, before any cell has warmed (the documented "born-grounded
 * first poll" residual).
 *
 * It must NOT outrank a render height the contact already had. That was the
 * 2026-08-21 defect: four Re:Earth refreshes in a row timed out, a parked
 * contact's cells went cold, and this guess overwrote a height that had been
 * sitting correctly on the mesh — dropping it through the ground until the
 * proxy recovered. With `priorRenderM` present the caller's existing sticky
 * fallback holds that height instead, which is what the owner asked for:
 * "hold the last known altitude until a fresh one comes in."
 *
 * @param {object} params
 * @param {number|null|undefined} params.geoAltM - Reported geo_altitude.
 * @param {number|null|undefined} params.baroAltM - Reported baro_altitude.
 * @param {number|null|undefined} params.priorRenderM - Render height this
 *   contact already had, if any.
 * @param {number|null|undefined} params.geoidN - Geoid undulation N here.
 * @returns {number|null} The geoid guess, or null when it must not be used.
 */
export function geoidSurfaceLastResortM({
  geoAltM,
  baroAltM,
  priorRenderM,
  geoidN,
}) {
  if (Number.isFinite(geoAltM) || Number.isFinite(baroAltM)) return null;
  if (Number.isFinite(priorRenderM)) return null;
  return Number.isFinite(geoidN) ? geoidN : null;
}

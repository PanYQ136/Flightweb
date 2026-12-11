import { approxDistanceKm as _approxDistanceKm } from './recordPolicy.js';
import { displayedKinematics } from '../../data/motionModel.js';
import * as Cesium from 'cesium';
import {
  rankContactMatch,
  CONTACT_MATCH_TIER,
} from '../../data/contactMatch.js';
import { LANDED_ALT_MAX_M, LANDED_SPEED_MAX_MPS } from './policy.js';
import { emergencyBroadcastPhrase } from '../../domain/aircraftEmergency.js';
import { createInventoryQueries } from './queriesInventory.js';
import { createQueryMethods } from './queriesMethods.js';

export function createQueries({
  flightState,
  services,
  parts,
  layer,
  resolveAsset,
}) {
  const { tr3bTypeLabel, tr3bAircraftClass } =
    services.presentation.aircraftPresentation;
  const { formatFlightLevel } = services.presentation.labels;
  const { isMilitaryIcao } = services.military;
  const { applyTrackedCameraFrame } = services.camera;
  const {
    setFocusDeemphasisParams,
    getFocusDeemphasisParams,
    setFocusEvidenceNowMs,
    advanceFocusEvidenceNowMs,
  } = services.presentation.focus;
  const { setAircraftRecessionParams, getAircraftRecessionParams } =
    services.presentation.recession;

  /**
   * Cheap equirectangular distance (km) — plenty accurate for the ~150 km
   * ground-floor clamp gate; runs once per contact per poll, so no trig-heavy
   * haversine needed.
   * @param {number} lat1 @param {number} lon1 @param {number} lat2 @param {number} lon2
   * @returns {number} Approximate great-circle distance in km.
   */

  /**
   * True when the aircraft's latest metadata reads "on or about the runway"
   * (low + slow) — see the landed fast-cull rationale above. Both gates must
   * hold, so a plane missing either datum keeps the normal grace.
   * @param {string} icao24 - ICAO 24-bit transponder address.
   * @returns {boolean}
   */

  function _likelyLanded(icao24) {
    const info = flightState.store.records.data.get(icao24);
    if (!info) return false;
    // Round 7 (owner: "fewer planes than OpenSky's own map" + "parked planes
    // never heal"): the fast cull only applies to contacts that were AIRBORNE
    // this session — its original target, the post-LANDING ghost. OpenSky's
    // ground coverage flaps constantly, so fast-culling every grounded contact
    // put parked planes in an evict/re-enter churn: each re-entry was a
    // brand-new contact with cold floor state (geoid-height first poll), so
    // the apron looked half-empty AND perpetually sunken. First-seen-grounded
    // contacts now ride the normal MISSING_POLL_LIMIT grace and keep their
    // identity (and warmed floors) across feed flaps.
    if (info.wasAirborne !== true) return false;
    // Was airborne, then grounded, then VANISHED from the poll — landed ghost.
    if (info.onGround) return true;
    return (
      Number.isFinite(info.altitude) &&
      info.altitude < LANDED_ALT_MAX_M &&
      Number.isFinite(info.velocity) &&
      info.velocity < LANDED_SPEED_MAX_MPS
    );
  }

  /**
   * Normalize a value to a trimmed string. A whitespace-only field ("   ") is
   * truthy, so every label chain must trim FIRST and then fall through.
   * @param {*} value - Any value (typically a metadata string or null).
   * @returns {string} Trimmed string, or '' if falsy.
   */

  function _toCleanText(value) {
    return String(value || '').trim();
  }

  /**
   * The layer's ONE label convention: spoken callsign → tail registration → raw
   * ICAO hex. A given aircraft always reads the same way, whatever the source.
   *
   * Registration is aircraft IDENTITY, not route, so unlike the origin/destination
   * line it is NOT plausibility-gated — an adsbdb tail number describes the
   * airframe itself and cannot go stale the way a leg can.
   *
   * This is a DISPLAY string only. Identity everywhere in this layer is `icao24`
   * (the `_billboards`/`_flightData` key, the `sourceId` detection declutter hashes,
   * the `id` that trackById/Context cohorts resolve) — never the label.
   * @param {string} icao24 - ICAO 24-bit transponder address (the identity key).
   * @param {Object|null|undefined} info - `_flightData` record for this aircraft.
   * @returns {string} Display label; never empty.
   */

  function _contactLabel(icao24, info) {
    return (
      _toCleanText(info?.callsign) || _toCleanText(info?.registration) || icao24
    );
  }

  /**
   * Build a public descriptor for one aircraft using its best current position
   * (dead-reckoned when history exists, billboard position otherwise).
   * @param {string} icao24 - ICAO 24-bit transponder address.
   * @returns {{icao24: string, callsign: string|null, position: Cesium.Cartesian3, latitude: number, longitude: number, altitudeM: number, velocityMps: number|null, track: number|null, verticalRateMps: number|null}|null}
   *   Descriptor with a cloned position, or null if the aircraft is unknown.
   */

  function _describeFlight(icao24) {
    // DATA, NOT PIXELS — deliberately UNFLOORED (2026-08-19). The display floor
    // lifts grounded contacts onto the visible mesh so the sprite you see is not
    // buried; that is a rendering correction, not a measurement. This descriptor
    // feeds query/analyst/subject APIs — `findByQuery` (voice track-by-name),
    // `getTrackedInfo` (cockpit + readout altitude), `getTrackedSubject`
    // (proximity counts and distances) — where the honest answer is what the
    // aircraft REPORTED, not where its icon was nudged to avoid clipping tiles.
    // `altitudeM` is therefore the barometric/aviation value and `renderAltitudeM`
    // the fix-time datum, neither of them the floored display height. No
    // user-visible surface renders `position` as the plane's on-screen location —
    // every visual consumer reads the floored per-frame cache instead (see
    // `_trackedDisplayPosition`). If that ever changes, floor this path too.
    const info = flightState.store.records.data.get(icao24);
    const bb = flightState.fleetView.billboards.get(icao24);
    const basePos =
      parts.motion._deadReckon(icao24) || (bb ? bb.position : null);
    if (!basePos) return null;
    const displayed = displayedKinematics({
      derivedSpeedMps: flightState._drSpeedMps,
      derivedTrackDeg: flightState._drCourseDeg,
      reportedSpeedMps: info?.velocity,
      reportedTrackDeg: info?.true_track,
    });
    const carto = Cesium.Cartographic.fromCartesian(
      basePos,
      Cesium.Ellipsoid.WGS84,
      flightState._scratchCarto,
    );
    if (!carto) return null;
    return {
      icao24,
      callsign: String(info?.callsign || '').trim() || null,
      position: Cesium.Cartesian3.clone(basePos),
      latitude: Cesium.Math.toDegrees(carto.latitude),
      longitude: Cesium.Math.toDegrees(carto.longitude),
      // The cockpit instrument reports aviation altitude, not the Cesium
      // ellipsoid height of the camera/ground-clamped render position. The
      // latter can be slightly negative over terrain near the surface.
      altitudeM: Number.isFinite(info?.altitude) ? info.altitude : carto.height,
      renderAltitudeM: Number.isFinite(info?.renderAltitudeM)
        ? info.renderAltitudeM
        : carto.height,
      onGround: info?.onGround === true,
      velocityMps: displayed.speedMps,
      track: displayed.trackDeg,
      // Climb/descent rate, the one kinematic field `mapAnalystRecord` already
      // published (as `verticalRateMps`) but this descriptor did not, so a
      // consumer reading the tracked seam had to reach back into `_flightData`
      // for it. Reported, never derived: `stickyNumber` in records.js keeps the
      // last value across a blank poll, and an absent rate stays null rather
      // than becoming a level-flight 0 the aircraft never transmitted.
      verticalRateMps: Number.isFinite(info?.verticalRate)
        ? info.verticalRate
        : null,
      stale: Boolean(
        flightState.store.records.missingPolls.get(icao24) ||
        flightState.store.records.isStaleVisual(icao24) ||
        flightState.store.feed._backoff,
      ),
      // This poll's transponder broadcast (not sticky; see records.js).
      squawk: info?.squawk ?? null,
      emergency: info?.emergency ? { ...info.emergency } : null,
      emergencyBroadcast: emergencyBroadcastPhrase(info?.emergency),
      // Latest known general aircraft-message contact; not the poll receipt time.
      lastContactAtMs: Number.isFinite(info?.lastContactEpochMs)
        ? info.lastContactEpochMs
        : null,
      airline: info?.airline ?? null,
      airlineIcao: info?.airlineIcao ?? null,
      // CLASS label follows the TR-3B conversion so every downstream card
      // (cockpit, Contacts, analyst) agrees with the triangle on screen.
      typeName: tr3bTypeLabel(icao24, info?.typeName ?? null),
      typeCode: tr3bTypeLabel(icao24, info?.typeCode ?? null),
      // IDENTITY, deliberately NOT converted: registration is the airframe's tail
      // number and feeds `_contactLabel`'s callsign → registration → hex chain, so
      // a converted contact keeps the label convention every other contact uses.
      // Trimmed like `callsign` above so every consumer (cockpit readout, voice
      // narration, getTrackedSubject) can use it as a label link without
      // re-guarding a whitespace-only enrichment value.
      registration: _toCleanText(info?.registration) || null,
      // R6：补全状态供详情卡区分「还在等 / 查无此数据 / 请求失败」。
      // 只有机型与航段走异步补全；其余字段本来就在这一帧里，没有加载态可言。
      enrichment: {
        type: flightState.enrichment.status.get(`t:${icao24}`) ?? 'none',
        route: (() => {
          const cs = String(info?.callsign || '')
            .trim()
            .toUpperCase();
          return cs
            ? (flightState.enrichment.status.get(`r:${cs}`) ?? 'none')
            : 'none';
        })(),
      },
      // R6：选中态涂装决策（家族近似 / 无 UV 底漆），与 3D 资产同源，供详情卡标注。
      paintApproximate: Boolean(
        parts.rendering._modelSpec(info, icao24)?.approximate,
      ),
      paintNoUv: Boolean(parts.rendering._modelSpec(info, icao24)?.noUv),
      paintGuess: Boolean(
        parts.rendering._modelSpec(info, icao24)?.liveryGuess,
      ),
      origin:
        info?.route && parts.tracking._routeIsPlausible(icao24, info.route)
          ? info.route.origin.code
          : null,
      destination:
        info?.route && parts.tracking._routeIsPlausible(icao24, info.route)
          ? info.route.destination.code
          : null,
      route:
        info?.route && parts.tracking._routeIsPlausible(icao24, info.route)
          ? {
              origin: { ...info.route.origin },
              destination: { ...info.route.destination },
            }
          : null,
      // R8：机龄 / 数据源 / 快照更新时间（源未提供即 null，UI 降级不编造）。
      ageYears: Number.isFinite(info?.ageYears) ? info.ageYears : null,
      source: flightState.store.feed._lastSource || null,
      sourceMode: flightState.store.feed._lastMode || null,
      updatedMs: Number.isFinite(flightState.store.feed._lastUpdate)
        ? flightState.store.feed._lastUpdate
        : null,
    };
  }

  function _normalizeTrackedIcao(candidate) {
    const normalized = String(candidate ?? '')
      .trim()
      .toLowerCase();
    return normalized || null;
  }

  /**
   * Map one aircraft's internal poll record to a plain JSON-safe analyst
   * record (analyst query engine seam). Pure — no Cesium types, no fetches;
   * enrichment fields read the CACHED adsbdb values only. Missing/unknown
   * fields are null, never NaN/undefined. The route-plausibility verdict is
   * computed by the CALLER (it needs the billboard position) and passed in,
   * so an implausible cached route is never surfaced as fact.
   * @param {string} icao24 - ICAO 24-bit transponder address.
   * @param {Object|null|undefined} info - `_flightData` record for this aircraft.
   * @param {{military?: boolean, routeOk?: boolean}} [flags] - Shared-registry
   *   military flag + route-plausibility verdict.
   * @returns {{id: string, icao24: string, callsign: string|null, lat: number|null,
   *   lon: number|null, altitudeM: number|null, speedMps: number|null,
   *   heading: number|null, verticalRateMps: number|null, onGround: boolean,
   *   military: boolean, aircraftClass: string|null, originCountry: string|null,
   *   operator: string|null, squawk: string|null, emergency: boolean,
   *   emergencyKind: string|null, emergencySource: 'squawk'|'ads-b'|null,
   *   emergencyBroadcast: string|null, lastContactAtMs: number|null, routeOrigin: string|null,
   *   routeDestination: string|null}}
   */

  function mapAnalystRecord(
    icao24,
    info,
    { military = false, routeOk = false } = {},
  ) {
    const num = (v) => (Number.isFinite(v) ? v : null);
    const text = (v) => {
      const t = String(v ?? '').trim();
      return t || null;
    };
    const callsign = text(info?.callsign);
    return {
      // Display identity for the narration layer. `id` is NOT a queryable field
      // (see ANALYST_LAYERS) and follow-ups carry whole records, so this is a
      // label, not a key — the engine keys on `icao24` below.
      id: callsign || text(info?.registration) || icao24,
      icao24,
      callsign,
      lat: num(info?.rawLat),
      lon: num(info?.rawLon),
      altitudeM: num(info?.altitude), // barometric/MSL — the aviation field, not the render height
      speedMps: num(info?.velocity),
      heading: num(info?.true_track),
      verticalRateMps: num(info?.verticalRate),
      onGround: info?.onGround === true,
      military,
      // A converted contact reports the class it RENDERS as, so an analyst
      // filter/superlative agrees with the triangle on screen.
      aircraftClass: tr3bAircraftClass(icao24, text(info?.klass)),
      originCountry: text(info?.originCountry),
      operator: text(info?.airline),
      squawk: text(info?.squawk),
      // True while this poll broadcast an emergency (7500/7600/7700 or the
      // ADS-B status); priority statuses (lifeguard, minfuel) report the kind
      // without the flag.
      emergency: info?.emergency?.severity === 'emergency',
      emergencyKind: text(info?.emergency?.kind),
      // Provenance, so a summary can say "broadcasting squawk 7700" rather
      // than "ADS-B reports general emergency" (or flatten both): 'squawk'
      // when the Mode A code names the status, 'ads-b' for the readsb field.
      emergencySource: text(info?.emergency?.source),
      emergencyBroadcast: emergencyBroadcastPhrase(info?.emergency),
      // Latest known general aircraft-message contact, retained if a poll
      // has no time. This is not the receipt time of the current status.
      lastContactAtMs: num(info?.lastContactEpochMs),
      routeOrigin: routeOk ? text(info?.route?.origin?.code) : null,
      routeDestination: routeOk ? text(info?.route?.destination?.code) : null,
    };
  }
  /**
   * R5：按查询给全机队排名，返回最多 limit 个描述符（最佳在前）。
   * 与 findByQuery 共用 contactMatch.js 的严格分层；同层按 icao24 稳定排序，
   * 因此同一查询在两次轮询之间不会给出不同顺序。
   * @param {string} query
   * @param {number} [limit=8]
   * @returns {Array<object>}
   */
  function _findCandidates(query, limit = 8) {
    if (
      !flightState.store.records.data ||
      flightState.store.records.data.size === 0
    )
      return [];
    const q = String(query || '')
      .trim()
      .toLowerCase();
    if (!q) return [];
    const capped = Math.max(1, Math.min(Number(limit) || 8, 20));
    const hits = [];
    for (const [icao24, info] of flightState.store.records.data) {
      const tier = rankContactMatch({
        query: q,
        hex: icao24,
        callsign: info?.callsign,
        registration: info?.registration,
      });
      if (tier === CONTACT_MATCH_TIER.NONE) continue;
      hits.push({ tier, id: icao24 });
      if (tier === CONTACT_MATCH_TIER.HEX_EXACT) break;
    }
    hits.sort(
      (a, b) =>
        a.tier - b.tier || String(a.id).localeCompare(String(b.id), 'en'),
    );
    const out = [];
    for (const hit of hits) {
      const described = _describeFlight(hit.id);
      if (described) out.push(described);
      if (out.length >= capped) break;
    }
    return out;
  }

  const inventoryQueries = createInventoryQueries({ flightState, parts });

  const methods = createQueryMethods({
    flightState,
    parts,
    layer,
    tr3bAircraftClass,
    formatFlightLevel,
    isMilitaryIcao,
    applyTrackedCameraFrame,
    setFocusDeemphasisParams,
    getFocusDeemphasisParams,
    setFocusEvidenceNowMs,
    advanceFocusEvidenceNowMs,
    setAircraftRecessionParams,
    getAircraftRecessionParams,
    inventoryQueries,
    _toCleanText,
    _contactLabel,
    _describeFlight,
    _normalizeTrackedIcao,
    mapAnalystRecord,
    _findCandidates,
  });

  return {
    _approxDistanceKm,
    _likelyLanded,
    _toCleanText,
    _contactLabel,
    _describeFlight,
    _normalizeTrackedIcao,
    mapAnalystRecord,
    methods,
  };
}

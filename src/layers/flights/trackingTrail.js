/**
 * Tracked-aircraft trail lifecycle.
 *
 * Extracted from tracking.js: accumulation of real fixes, the delayed body
 * clock, the live head polyline, OpenSky backfill, and teardown. The factory
 * owns no module-level state; every latch stays on flightState.tracking so a
 * deselect/re-track sees the same boundary the rest of the layer does.
 */
import * as Cesium from 'cesium';
import { displayLatLon } from '../../geo/coordFrame.js';
import { trailHeadStart } from '../../render/modelVisualAnchor.js';
import {
  buildTrailBody,
  buildTrailHead,
  headSamplingForDistance,
  normalizeTrailFix,
  normalizeTrailFixes,
  trailFixAtOrBefore,
  TRAIL_BODY_MAX_POINTS,
} from '../../render/trailPath.js';
import { trailColorAt } from '../../render/trailColor.js';
import { interpolateFixMetadata } from './trailScrubCore.js';
import { createTrailScrub } from './trailScrub.js';
import { RENDER_DELAY_SEC, TRAIL_COLOR, TRAIL_MAX_POINTS } from './policy.js';

const MIN_FIX_DISTANCE_SQ = 0.05 * 0.05;

/**
 * Cap a chronological fix list without dropping its origin or live tail.
 * `slice(-maxPoints)` used to remove the OLDEST fixes once a full-flight
 * backfill plus live accumulation crossed the cap, which is exactly the
 * "history ends mid-cruise" failure the owner reported. Decimation preserves
 * `fixes[0]` and `fixes[last]`; the renderer still caps its own geometry at
 * TRAIL_BODY_MAX_POINTS.
 * @param {Array<object>} fixes
 * @param {number} maxPoints
 * @returns {Array<object>}
 */
function capTrailFixes(fixes, maxPoints) {
  if (!Array.isArray(fixes) || fixes.length <= maxPoints) return fixes;
  if (maxPoints <= 1) return fixes.slice(0, Math.max(1, maxPoints));
  const out = new Array(maxPoints);
  const stride = (fixes.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) {
    out[i] = fixes[Math.round(i * stride)];
  }
  out[0] = fixes[0];
  out[maxPoints - 1] = fixes[fixes.length - 1];
  return out;
}

export function createTrackingTrail({ flightState, parts, services }) {
  const { create: createTrail } = services.trail;
  const { ensureGeoidReady, geoidHeight } = services.terrain.geoid;
  const { resolveGroundFloorCellsBounded, floorAltitudeM, cachedGroundFloor } =
    services.terrain.groundFloor;
  /** Reusable Cartesian3 pool for the per-frame head CallbackProperty (zero GC). */
  const headPool = [];
  /** Separate pool for the scrub path curve (never shared with the draw path). */
  const scrubHeadPool = [];
  const scrubHeadStart = new Cesium.Cartesian3();
  /** Per-instance handle so clearTrail/startTrail cancels pending retries cleanly. */
  let backfillRetryTimer = null;

  function cancelBackfillRetry() {
    if (backfillRetryTimer != null) {
      clearTimeout(backfillRetryTimer);
      backfillRetryTimer = null;
    }
  }

  function scheduleBackfillRetry(
    icao24,
    token,
    oldestFixEpochSec,
    attempt,
    delayMs,
  ) {
    if (
      attempt >= 2 ||
      token !== flightState.tracking.trailBackfillToken ||
      icao24 !== flightState.tracking.icao ||
      flightState.lifetime?.signal?.aborted
    ) {
      return;
    }
    cancelBackfillRetry();
    backfillRetryTimer = setTimeout(() => {
      backfillRetryTimer = null;
      if (
        token === flightState.tracking.trailBackfillToken &&
        icao24 === flightState.tracking.icao &&
        !flightState.lifetime?.signal?.aborted
      ) {
        backfillTrail(icao24, token, oldestFixEpochSec, attempt + 1).catch(
          () => {},
        );
      }
    }, delayMs);
  }

  /**
   * Append one real fix to the tracked aircraft's trail accumulation. The
   * body is NOT rebuilt here when the fix is still ahead of the delayed
   * display clock — the preRender clock check promotes it when the aircraft
   * actually reaches it, so a new poll never redraws the visible tail.
   * @param {object} fix - { position, timeSec, trackDeg, speedMps, verticalRateMps }
   */
  function appendFix(fix) {
    const normalized = normalizeTrailFix(fix);
    if (!normalized) return;
    const fixes = flightState.tracking.trailFixes;
    const last = fixes[fixes.length - 1];
    if (last) {
      if (normalized.timeSec <= last.timeSec) {
        if (normalized.timeSec === last.timeSec)
          fixes[fixes.length - 1] = normalized;
        return;
      }
      if (
        Cesium.Cartesian3.distanceSquared(last.position, normalized.position) <
        MIN_FIX_DISTANCE_SQ
      )
        return;
    }
    fixes.push(normalized);
    if (fixes.length > TRAIL_MAX_POINTS) {
      const capped = capTrailFixes(fixes, TRAIL_MAX_POINTS);
      fixes.splice(0, fixes.length, ...capped);
    }
    // A late fix (at/behind the display clock) belongs in the body right away.
    // A future fix waits for trailFrame to cross it; marking the body dirty
    // here would rebuild identical geometry on the next frame.
    if (normalized.timeSec <= displayTimeSec()) {
      flightState.tracking.trailBodyDirty = true;
      refreshDisplay();
    }
  }

  /** Current delayed display clock, epoch seconds. */
  function displayTimeSec() {
    return (Date.now() - RENDER_DELAY_SEC * 1000) / 1000;
  }

  /**
   * Rebuild the static trail body through the last fix at/before the delayed
   * display clock. The body is one continuous Hermite path; the dynamic head
   * continues the same curve to the aircraft.
   * @param {number} [timeSec]
   */
  function refreshDisplay(timeSec = displayTimeSec()) {
    if (!flightState.tracking.trail) return;
    const built = buildTrailBody(flightState.tracking.trailFixes, timeSec, {
      maxPoints: TRAIL_BODY_MAX_POINTS,
      normalized: true,
      // The model writes its displayed course into the shared per-icao map.
      // Pinning the trail's final tangent to that value keeps the line the
      // user sees behind the tail parallel to the nose during turns; the
      // head curve already uses the same course at its end.
      endTrackDeg:
        flightState.fleetView.displayCourse.get(flightState.tracking.icao) ??
        null,
    });
    flightState.tracking.trailBodyEndFix = built.endFix;
    flightState.tracking.trailBodyEndTimeSec = built.endFix
      ? built.endFix.timeSec
      : null;
    flightState.tracking.trailBodyDirty = false;
    // 2026-12-13: heights ride along with positions so the renderer can grade
    // each segment by altitude (src/render/trailColor.js).
    flightState.tracking.trail.setPositions(built.positions, built.heights);
    flightState.tracking.trailPathPositions = built.positions;
    flightState.tracking.trailPathHeights = built.heights;
    const meta = interpolateFixMetadata(
      built.positions,
      flightState.tracking.trailFixes.slice(0, built.endIndex + 1),
    );
    flightState.tracking.trailPathTimes = meta.times;
    flightState.tracking.trailPathSpeeds = meta.speeds;

    // Keep the live head in the same hue family as the body's last point, or
    // a warm low-altitude tail would end in a cyan line.
    const headEntity = flightState.tracking.trailHeadEntity;
    if (
      headEntity &&
      headEntity.polyline &&
      Array.isArray(built.heights) &&
      built.heights.length > 0
    ) {
      const headColor = trailColorAt(
        built.heights[built.heights.length - 1],
        1,
      );
      headEntity.polyline.material = headColor.withAlpha(0.9);
      headEntity.polyline.depthFailMaterial = headColor.withAlpha(0.45);
    }
    flightState.tracking.trailBodyVersion =
      (flightState.tracking.trailBodyVersion || 0) + 1;
  }

  /**
   * The body used to redraw on every poll, even for fixes that were still
   * ahead of the 30 s delayed icon. This 10 Hz clock check promotes a fix only
   * when the displayed aircraft reaches it; between crossings the body array
   * stays untouched, which is what removes the visible "segment refresh".
   */
  function trailFrame() {
    if (!flightState.tracking.icao || !flightState.tracking.trail) return;
    const now = Date.now();
    if (now - flightState.tracking.trailFrameLastMs < 80) return;
    flightState.tracking.trailFrameLastMs = now;
    const timeSec = displayTimeSec();
    const endFix = trailFixAtOrBefore(flightState.tracking.trailFixes, timeSec);
    const endTimeSec = endFix ? endFix.timeSec : null;
    if (
      flightState.tracking.trailBodyDirty ||
      endTimeSec !== flightState.tracking.trailBodyEndTimeSec
    )
      refreshDisplay(timeSec);
  }

  /** Install the body-clock listener once per tracking session. */
  function startFrameLoop() {
    if (
      flightState.tracking.trailPreRenderRemove ||
      !flightState._viewer?.scene?.preRender
    )
      return;
    flightState.tracking.trailFrameLastMs = 0;
    flightState.tracking.trailPreRenderRemove =
      flightState._viewer.scene.preRender.addEventListener(trailFrame);
  }

  /**
   * Start the trail for a newly tracked aircraft: seed it with the short
   * dead-reckoning history (chronological), render immediately, then
   * fire-and-forget a backfill that fills the current flight from its origin.
   * @param {string} icao24 - ICAO 24-bit transponder address being tracked.
   */
  function startTrail(icao24) {
    cancelBackfillRetry();
    flightState.tracking.trailBackfillToken += 1;
    flightState.tracking.trailFixes = [];
    flightState.tracking.trailBodyEndFix = null;
    flightState.tracking.trailBodyEndTimeSec = null;
    flightState.tracking.trailBodyDirty = false;
    flightState.tracking.trailBodyVersion =
      (flightState.tracking.trailBodyVersion || 0) + 1;
    const history = flightState.fleetView.positionHistory.get(icao24) || [];
    // Seed only fixes at/behind the DELAYED display time (now − RENDER_DELAY_SEC). The
    // newest ~RENDER_DELAY_SEC of fixes are AHEAD of the displayed icon; including them
    // would draw the trail in front of the plane. They join the trail via appendFix
    // as they age past the delay.
    Cesium.JulianDate.now(flightState._scratchWarmupNow);
    const seedRenderTime = Cesium.JulianDate.addSeconds(
      flightState._scratchWarmupNow,
      -RENDER_DELAY_SEC,
      flightState._scratchWarmupTime,
    );
    const seeded = [];
    for (const fix of history) {
      if (Cesium.JulianDate.lessThanOrEquals(fix.time, seedRenderTime)) {
        seeded.push({
          timeSec: Cesium.JulianDate.toDate(fix.time).getTime() / 1000,
          position: fix.position,
          trackDeg: fix.track,
          speedMps: fix.velocity,
          verticalRateMps: null,
        });
      }
    }
    flightState.tracking.trailFixes = normalizeTrailFixes(seeded);
    if (!flightState.tracking.trail && flightState._viewer) {
      flightState.tracking.trail = createTrail(flightState._viewer, {
        color: TRAIL_COLOR,
        width: 2.5,
      });
    }
    flightState.tracking.trail?.setVisible(!flightState._cockpitContactMode);
    // Live head: the last body fix -> current delayed trail anchor, sampled as a
    // short curve from the SAME Hermite family as the body. Updated every frame via
    // a CallbackProperty; only the body owns the expensive full-array rebuild.
    if (!flightState.tracking.trailHeadEntity && flightState._viewer) {
      flightState.tracking.trailHeadEntity = flightState._viewer.entities.add({
        // 'gev-trail' namespace (round 6): claimed by trailRenderer's pick
        // owner so a click on the head segment never reads as empty space.
        id: `gev-trail:fl-head-${++flightState.tracking.trailHeadSeq}`,
        show: !flightState._cockpitContactMode,
        polyline: {
          positions: new Cesium.CallbackProperty(() => {
            const endFix = flightState.tracking.trailBodyEndFix;
            if (
              !flightState.tracking.icao ||
              !endFix ||
              parts.motion._isTrackWarmingUp()
            )
              return [];
            const head =
              parts.motion._trackedTrailCached() ||
              parts.motion._trackedDisplayPosition(flightState.tracking.icao);
            if (!head) return [];
            // On a contact that has not moved this segment runs from inside the
            // model out to its own anchor — a line through the fuselage. The END
            // never gives, so a moving trail still terminates on the tail; the
            // START is what slides, from nothing on a parked contact out to the
            // whole segment once it has cleared its own envelope.
            // See trailHeadStart. Read `head` in place and clone only on the draw
            // path — a suppressed parked contact runs this every frame.
            const from = trailHeadStart(
              endFix.position,
              head,
              parts.motion._trackedModelCenterWorld(),
              parts.motion._trackedModelEnvelopeM(),
              flightState._scratchTrailHead,
            );
            if (!from) return [];
            const courseDeg =
              parts.motion._trackedDisplayCourse?.() ?? endFix.trackDeg;
            const camPos = flightState._viewer?.camera?.positionWC;
            const cameraDistanceM = camPos
              ? Cesium.Cartesian3.distance(camPos, head)
              : null;
            const { spacingM, maxPoints } =
              headSamplingForDistance(cameraDistanceM);
            return buildTrailHead(from, head, {
              startTrackDeg: endFix.trackDeg,
              endTrackDeg: courseDeg,
              verticalRateMps: endFix.verticalRateMps,
              spacingM,
              maxPoints,
              out: headPool,
            });
          }, false),
          width: 2.5,
          material: Cesium.Color.fromCssColorString(TRAIL_COLOR).withAlpha(0.9),
          // Round 4: the head must never vanish into the mesh either (dimmed
          // when occluded so depth still reads).
          depthFailMaterial:
            Cesium.Color.fromCssColorString(TRAIL_COLOR).withAlpha(0.45),
          arcType: Cesium.ArcType.NONE,
        },
      });
    }
    startFrameLoop();
    refreshDisplay();
    scrub.attachInput();

    const oldestFixEpochSec = history.length
      ? Cesium.JulianDate.toDate(history[0].time).getTime() / 1000
      : Infinity;
    // Fire-and-forget, but never unhandled: any rejection (geoid chunk, terrain
    // resolve, Cesium primitive) must not surface as a global unhandledrejection.
    backfillTrail(
      icao24,
      flightState.tracking.trailBackfillToken,
      oldestFixEpochSec,
    ).catch((error) => {
      console.warn('[Data:Flights] Trail backfill failed:', error);
    });
  }

  /**
   * Fire-and-forget track backfill (PRD F1). On success, splices waypoints
   * strictly older than the oldest seeded fix AHEAD of the locally
   * accumulated fine segment. The server already trims its archive to the
   * last continuous flight, so this seeds the CURRENT flight's origin, not a
   * generic recent slice. Any failure (404/429/timeout/malformed) silently
   * keeps the local-only trail.
   */
  async function backfillTrail(icao24, token, oldestFixEpochSec, attempt = 0) {
    let path = null;
    let replace = false;
    let incomplete = false;
    try {
      const timeoutSignal =
        typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(8000)
          : undefined;
      const lifeSignal = flightState.lifetime?.signal;
      const signal =
        lifeSignal && typeof AbortSignal.any === 'function' && timeoutSignal
          ? AbortSignal.any([lifeSignal, timeoutSignal])
          : (lifeSignal ?? timeoutSignal);
      const track = await flightState.store.feed._source.getTrack?.(
        flightState.store.records.data.get(icao24)?.sourceReference ?? icao24,
        { signal },
      );
      path = track?.records ?? null;
      // 源声明“这是一整段完整历史”（离线演示）时，替换本地按 30 s 快照
      // 累积的种子，避免旧的最近点把回填挡在 `oldestFixEpochSec` 之外。
      replace = track?.replace === true;
      incomplete = track?.complete === false;
    } catch {
      if (flightState.lifetime?.signal?.aborted) return;
      // OpenSky 429/timeout is transient; a single failed attempt used to
      // leave the rest of the session with no history at all. Retry twice with
      // a short backoff while this aircraft is still the tracked target.
      scheduleBackfillRetry(
        icao24,
        token,
        oldestFixEpochSec,
        attempt,
        15_000 * (attempt + 1),
      );
      return; // silent fallback to the accumulated trail
    }
    if (
      !path ||
      token !== flightState.tracking.trailBackfillToken ||
      icao24 !== flightState.tracking.icao ||
      flightState.lifetime?.signal?.aborted
    )
      return;
    if (Array.isArray(path) && !path.length && replace && incomplete) {
      scheduleBackfillRetry(
        icao24,
        token,
        oldestFixEpochSec,
        attempt,
        1_500 * (attempt + 1),
      );
      return;
    }

    // OpenSky track waypoints: [time, latitude, longitude, baro_altitude, true_track, on_ground]
    // Height-datum fix (Task 6): /tracks only ever reports barometric/MSL altitude
    // (no per-waypoint geo_altitude in this endpoint), so waypoint render height is
    // the documented visual FALLBACK baroM + geoidHeight(waypointLat, waypointLon)
    // — geometrically approximate, not exact, same honesty caveat as the live
    // baro-fallback branch of pickRenderAltitudeM.
    try {
      await ensureGeoidReady();
    } catch (error) {
      // geoid.js drops its rejected promise so a later pass can retry; this pass
      // simply keeps the un-corrected trail instead of rejecting the backfill.
      console.warn(
        '[Data:Flights] Trail backfill skipped: geoid grid unavailable',
        error,
      );
      return;
    }
    // The target/token may have changed while the geoid grid was loading;
    // stop before parsing and resolving terrain for a stale aircraft.
    if (
      token !== flightState.tracking.trailBackfillToken ||
      icao24 !== flightState.tracking.icao ||
      flightState.lifetime?.signal?.aborted
    )
      return;
    const parsed = [];
    for (const waypoint of path) {
      const {
        observedAtMs,
        latitude: lat,
        longitude: lon,
        baroAltitudeM: baroAlt,
      } = waypoint;
      const time = observedAtMs / 1000;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (!Number.isFinite(time) || (!replace && time >= oldestFixEpochSec))
        continue;
      parsed.push({ lat, lon, baroAlt, timeSec: time });
    }
    if (!parsed.length) {
      if (replace && incomplete) {
        scheduleBackfillRetry(
          icao24,
          token,
          oldestFixEpochSec,
          attempt,
          1_500 * (attempt + 1),
        );
      }
      return;
    }

    // Field-test fix (WAKE01 trail-underground, 2026-07-06): resolve the coarse
    // ellipsoidal ground along the track and floor every waypoint at it so low
    // baro segments never dive below the mesh; a no-baro waypoint (predominantly
    // taxi/ground segments in /tracks) sits ON the surface when the floor is known.
    // Round-2 fix (owner: "trails suddenly much shorter / not loading"): the
    // resolve is BOUNDED (≤1.2 s), not a blocking await — a cold Re:Earth
    // lookup across a long path could stall the paint for seconds-to-timeout.
    // Paint with whatever cells are warm; the resolve keeps filling the cache
    // in the background for the next paint/select.
    try {
      await resolveGroundFloorCellsBounded(parsed);
    } catch (error) {
      // Terrain lookup is advisory: the floor cache stays cold for these cells,
      // floorAltitudeM() then keeps the baro altitude. Never abort the prefill.
      console.warn(
        '[Data:Flights] Trail ground-floor resolve failed; painting unfloored',
        error,
      );
    }
    // Re-check the backfill token after the await (same guard as post-fetch):
    // tracking may have moved on while the terrain race was in flight.
    if (
      token !== flightState.tracking.trailBackfillToken ||
      icao24 !== flightState.tracking.icao ||
      flightState.lifetime?.signal?.aborted
    )
      return;

    const older = [];
    let lastAltM = null; // carry-forward for no-baro points whose cell isn't warm yet
    for (const { lat, lon, baroAlt, timeSec } of parsed) {
      const baroM = Number.isFinite(baroAlt)
        ? baroAlt + geoidHeight(lat, lon)
        : null;
      let altM = floorAltitudeM(baroM, cachedGroundFloor(lat, lon));
      // No baro + unresolved floor: hold the previous waypoint's altitude
      // (continuity — never a dive/spike to a made-up height). Leading points
      // with nothing to carry keep the old 10 km airborne default.
      if (altM == null) altM = lastAltM != null ? lastAltM : 10000;
      lastAltM = altM;
      const [dispLat, dispLon] = displayLatLon(lat, lon);
      older.push({
        timeSec,
        position: Cesium.Cartesian3.fromDegrees(dispLon, dispLat, altM),
        // /tracks has no per-waypoint heading; the curve falls back to the
        // chord course for these historical points.
        trackDeg: null,
        speedMps: null,
        verticalRateMps: null,
      });
    }

    flightState.tracking.trailFixes = capTrailFixes(
      normalizeTrailFixes(
        replace ? older : older.concat(flightState.tracking.trailFixes),
      ),
      TRAIL_MAX_POINTS,
    );
    flightState.tracking.trailBodyDirty = true;
    refreshDisplay();
  }

  /** Clear the rendered trail and accumulation; invalidate pending backfills. */
  function clearTrail() {
    scrub.dispose();
    cancelBackfillRetry();
    flightState.tracking.trailBackfillToken += 1;
    flightState.tracking.trailFixes = [];
    flightState.tracking.trailBodyEndFix = null;
    flightState.tracking.trailBodyEndTimeSec = null;
    flightState.tracking.trailBodyDirty = false;
    headPool.length = 0;
    if (flightState.tracking.trailPreRenderRemove) {
      try {
        flightState.tracking.trailPreRenderRemove();
      } catch {
        /* scene already torn down */
      }
      flightState.tracking.trailPreRenderRemove = null;
    }
    if (flightState.tracking.trail) flightState.tracking.trail.clear();
    if (
      flightState.tracking.trailHeadEntity &&
      flightState._viewer &&
      !flightState._viewer.isDestroyed()
    ) {
      try {
        flightState._viewer.entities.remove(
          flightState.tracking.trailHeadEntity,
        );
      } catch {
        /* already gone */
      }
    }
    flightState.tracking.trailHeadEntity = null;
    flightState.tracking.trailPathPositions = [];
    flightState.tracking.trailPathHeights = [];
    flightState.tracking.trailPathTimes = [];
    flightState.tracking.trailPathSpeeds = [];
    flightState.tracking.trailBodyVersion =
      (flightState.tracking.trailBodyVersion || 0) + 1;
  }

  /** Destroy the trail primitive entirely (layer disable/teardown). */
  function destroyTrail() {
    scrub.dispose();
    clearTrail();
    if (flightState.tracking.trail) {
      flightState.tracking.trail.destroy();
      flightState.tracking.trail = null;
    }
  }

  /**
   * Path consumed by the scrub controller. The body is the full visible
   * history; the live head is appended so dragging to the right end reaches
   * the aircraft's current position rather than the 30 s-delayed body end.
   */
  function scrubPath() {
    const tracking = flightState.tracking;
    const basePositions = Array.isArray(tracking.trailPathPositions)
      ? tracking.trailPathPositions
      : [];
    const baseHeights = Array.isArray(tracking.trailPathHeights)
      ? tracking.trailPathHeights
      : [];
    const baseTimes = Array.isArray(tracking.trailPathTimes)
      ? tracking.trailPathTimes
      : [];
    const baseSpeeds = Array.isArray(tracking.trailPathSpeeds)
      ? tracking.trailPathSpeeds
      : [];
    const positions = basePositions.slice();
    const heights = baseHeights.slice();
    const times = baseTimes.slice();
    const speeds = baseSpeeds.slice();
    if (positions.length < 2) {
      const history = flightState.fleetView.positionHistory.get(tracking.icao);
      if (Array.isArray(history)) {
        for (
          let i = Math.max(0, history.length - 12);
          i < history.length;
          i++
        ) {
          const fix = history[i];
          if (!fix?.position) continue;
          positions.push(Cesium.Cartesian3.clone(fix.position));
          heights.push(trailHeight(fix.position));
          times.push(Cesium.JulianDate.toDate(fix.time).getTime() / 1000);
          speeds.push(Number.isFinite(fix.velocity) ? fix.velocity : null);
        }
      }
    }
    const head =
      parts.motion._trackedTrailCached?.() ||
      parts.motion._trackedDisplayPosition?.(tracking.icao);
    const endFix = tracking.trailBodyEndFix;
    const velocity = flightState.store.records.data.get(
      tracking.icao,
    )?.velocity;
    if (head && endFix) {
      // Appending the head as ONE straight chord (the old behaviour) meant the
      // clickable line left the drawn curve exactly where users aim most: the
      // last 30 s behind the aircraft. Rebuild the same Hermite head the
      // renderer draws, with the same sampling parameters, so the scrub path
      // and the visible line are the same geometry.
      const from = trailHeadStart(
        endFix.position,
        head,
        parts.motion._trackedModelCenterWorld?.(),
        parts.motion._trackedModelEnvelopeM?.(),
        scrubHeadStart,
      );
      if (from) {
        const cameraPosition = flightState._viewer?.camera?.positionWC;
        const cameraDistanceM = cameraPosition
          ? Cesium.Cartesian3.distance(cameraPosition, head)
          : null;
        const sampling = headSamplingForDistance(cameraDistanceM);
        const courseDeg =
          parts.motion._trackedDisplayCourse?.() ?? endFix.trackDeg;
        const curve = buildTrailHead(from, head, {
          startTrackDeg: endFix.trackDeg,
          endTrackDeg: courseDeg,
          verticalRateMps: endFix.verticalRateMps,
          spacingM: sampling.spacingM,
          maxPoints: sampling.maxPoints,
          out: scrubHeadPool,
        });
        appendScrubHead(curve, endFix, velocity, {
          positions,
          heights,
          times,
          speeds,
        });
      }
    }
    return { positions, heights, times, speeds };
  }

  /**
   * Append the live head curve with a continuous clock.
   *
   * The aircraft is rendered at `now − RENDER_DELAY_SEC`, so the head END is
   * the display time, not wall-clock now: the old `Date.now()` timestamp made
   * the right end of the scrub bar read 30 s ahead of the aircraft. Time and
   * speed are distributed by arc length between the last real fix and the
   * displayed anchor; heights come from each curve vertex itself.
   */
  function appendScrubHead(curve, endFix, velocity, out) {
    if (!Array.isArray(curve) || curve.length < 2 || !out) return;
    const { positions, heights, times, speeds } = out;
    const last = positions[positions.length - 1];
    // Skip a duplicate start vertex; a trimmed (parked-envelope) start still
    // needs to be appended so the clickable line begins where the drawn head
    // begins.
    const firstIndex =
      last && Cesium.Cartesian3.distanceSquared(last, curve[0]) < 0.0025
        ? 1
        : 0;
    if (firstIndex >= curve.length) return;
    const cumulative = new Array(curve.length);
    cumulative[0] = 0;
    for (let i = 1; i < curve.length; i += 1) {
      cumulative[i] =
        cumulative[i - 1] + Cesium.Cartesian3.distance(curve[i - 1], curve[i]);
    }
    const total = cumulative[curve.length - 1];
    const startTimeSec = Number.isFinite(endFix?.timeSec)
      ? endFix.timeSec
      : null;
    const endTimeSec = displayTimeSec();
    const startSpeedMps = Number.isFinite(endFix?.speedMps)
      ? endFix.speedMps
      : null;
    const endSpeedMps = Number.isFinite(velocity) ? velocity : null;
    for (let i = firstIndex; i < curve.length; i += 1) {
      const fraction =
        total > 1e-6 ? cumulative[i] / total : i / (curve.length - 1);
      positions.push(Cesium.Cartesian3.clone(curve[i]));
      heights.push(trailHeight(curve[i]));
      times.push(
        startTimeSec != null && endTimeSec != null
          ? startTimeSec + (endTimeSec - startTimeSec) * fraction
          : (endTimeSec ?? startTimeSec),
      );
      speeds.push(
        startSpeedMps != null && endSpeedMps != null
          ? startSpeedMps + (endSpeedMps - startSpeedMps) * fraction
          : (endSpeedMps ?? startSpeedMps),
      );
    }
  }

  function trailHeight(position) {
    const carto = Cesium.Cartographic.fromCartesian(position);
    return carto && Number.isFinite(carto.height) ? carto.height : 0;
  }

  const scrub = createTrailScrub({
    flightState,
    parts,
    services,
    getPath: scrubPath,
  });

  return {
    appendFix,
    displayTimeSec,
    refreshDisplay,
    trailFrame,
    startFrameLoop,
    startTrail,
    clearTrail,
    destroyTrail,
    scrub,
  };
}

/**
 * @module motionDeadReckon
 * @description Delayed-fix interpolation and bounded coasting for fleet motion.
 */

import * as Cesium from 'cesium';
import {
  COURSE_HOLD_SPEED_MPS,
  speedRamp,
  courseBetweenCartesians,
  staleCoastLimitSeconds,
  arcOffsetEnu,
} from '../../data/motionModel.js';
import { lerpAngleDeg } from '../../geo/math.js';
import { FOCUS_EVIDENCE_DEV, RENDER_DELAY_SEC } from './policy.js';

// Fixes leave the cache with their history; corrected positions invalidate
// the local frame even when the existing Cartesian is mutated in place.
const fixFrames = new WeakMap();

export function deadReckon(flightState, icao24, result, sampledRenderTime) {
  const info = flightState.store.records.data.get(icao24);
  if (FOCUS_EVIDENCE_DEV && flightState._focusEvidenceIds.has(icao24)) {
    const position = flightState.fleetView.billboards.get(icao24)?.position;
    flightState._drCourseDeg = info?.true_track || 0;
    flightState._drSpeedMps = info?.velocity || 0;
    flightState._drCourseHold = flightState._drSpeedMps < COURSE_HOLD_SPEED_MPS;
    flightState._drExtrapolating = false;
    return position
      ? Cesium.Cartesian3.clone(position, result || new Cesium.Cartesian3())
      : null;
  }
  const history = flightState.fleetView.positionHistory.get(icao24);
  if (!history || history.length === 0) {
    flightState._drCourseDeg = null;
    flightState._drSpeedMps = null;
    flightState._drCourseHold = false;
    flightState._drExtrapolating = false;
    return null;
  }

  const out = result || new Cesium.Cartesian3();
  // Render one poll interval behind real time so we interpolate between
  // two KNOWN fixes whenever possible (see RENDER_DELAY_SEC rationale).
  const renderTime =
    sampledRenderTime ??
    Cesium.JulianDate.addSeconds(
      Cesium.JulianDate.now(flightState._scratchRenderTime),
      -RENDER_DELAY_SEC,
      flightState._scratchRenderTime,
    );

  // Bracketing pair: interpolate — no extrapolation error, no snap-back.
  for (let i = history.length - 1; i >= 1; i--) {
    const a = history[i - 1];
    const b = history[i];
    if (
      Cesium.JulianDate.lessThanOrEquals(a.time, renderTime) &&
      Cesium.JulianDate.lessThanOrEquals(renderTime, b.time)
    ) {
      const span = Cesium.JulianDate.secondsDifference(b.time, a.time);
      const t =
        span > 0
          ? Cesium.JulianDate.secondsDifference(renderTime, a.time) / span
          : 1.0;
      // Course of the DISPLAYED motion. The chord is only trustworthy when the
      // segment covers real ground (at hover its direction is GPS jitter; on a
      // slow tight turn it STEPS the whole per-segment turn at each boundary),
      // so it is blended against the reported per-fix track by displayed
      // ground speed — and the track is TIME-INTERPOLATED between the fixes so
      // a slow turner's nose advances continuously through the segment instead
      // of snapping once per poll. Helicopters always use the reported track
      // (rotorcraft chords are noise-dominated at their typical speeds).
      const chordLenM = Cesium.Cartesian3.distance(a.position, b.position);
      const segSpeed =
        span > 0 ? chordLenM / span : (info && info.velocity) || 0;
      const fallbackTrack = (info && info.true_track) || 0;
      const trackFrom = Number.isFinite(a.track) ? a.track : fallbackTrack;
      const trackTo = Number.isFinite(b.track) ? b.track : trackFrom;
      const trackCourse = lerpAngleDeg(trackFrom, trackTo, t);
      const w = info && info.klass === 'helicopter' ? 0 : speedRamp(segSpeed);
      const chordCourse =
        w > 0 ? courseBetweenCartesians(a.position, b.position) : null;
      flightState._drCourseDeg =
        chordCourse != null
          ? lerpAngleDeg(trackCourse, chordCourse, w)
          : trackCourse;
      flightState._drSpeedMps = segSpeed;
      flightState._drCourseHold = segSpeed < COURSE_HOLD_SPEED_MPS;
      flightState._drExtrapolating = false;
      return Cesium.Cartesian3.lerp(a.position, b.position, t, out);
    }
  }

  const newest = history[history.length - 1];
  const elapsedSec = Cesium.JulianDate.secondsDifference(
    renderTime,
    newest.time,
  );
  if (elapsedSec <= 0) {
    // Warm-up: renderTime predates ALL history (freshly seen / just-started-tracking
    // aircraft, before RENDER_DELAY_SEC of history has accumulated, so no bracketing
    // pair exists yet). Render at the DELAYED renderTime — preserving the 30s-behind
    // invariant — by extrapolating the OLDEST fix BACKWARD to renderTime. As history
    // fills, renderTime advances toward the first fix and the icon glides FORWARD into
    // the bracketing interpolation above with NO freeze and NO backward snap. (Holding
    // the oldest fix froze the icon; extrapolating the NEWEST fix to wall-clock now made
    // the icon jump back ~one poll interval the instant interpolation took over.)
    const oldest = history[0];
    const lookbackSec = Cesium.JulianDate.secondsDifference(
      oldest.time,
      renderTime,
    ); // ≥ 0
    return extrapolateFix(
      flightState,
      oldest,
      info,
      -Math.min(lookbackSec, 60),
      out,
      (info && info.turnRateDps) || 0,
    );
  }

  // Newest POSITION is older than renderTime. OpenSky can still be receiving
  // fresh contact/kinematic messages for that aircraft; freezing at a hard
  // 60 s-after-position boundary produced the visible stop → catch-up → stop
  // cadence. Coast through the latest real contact plus a bounded grace
  // window, with an absolute cap so a stale cached feed cannot drift forever.
  const coastLimitSec = staleCoastLimitSeconds({
    // `epochMs` is captured once when the poll is normalized. Avoid allocating
    // a Date per aircraft on every 12 Hz fleet tick.
    fixEpochMs: Number.isFinite(newest.epochMs)
      ? newest.epochMs
      : Cesium.JulianDate.toDate(newest.time).getTime(),
    lastContactEpochMs: info?.lastContactEpochMs,
    // Permit one minute of contact grace but cap any cached-feed drift at
    // five minutes. Source backoff is exposed separately as a STALE cue.
    minimumSec: 60,
    maximumSec: 300,
  });
  return extrapolateFix(
    flightState,
    newest,
    info,
    Math.min(elapsedSec, coastLimitSec),
    out,
    (info && info.turnRateDps) || 0,
  );
}

/**
 * Dead-reckon a fix along its own velocity/track by `dt` seconds, integrating a
 * constant-rate-turn arc when `turnRateDps` is significant (straight line
 * otherwise). Positive `dt` projects FORWARD (after the fix); negative `dt`
 * projects BACKWARD (before the fix) — used for warm-up, estimating where the
 * aircraft was before its first observed fix. ENU frame: east = +X, north = +Y,
 * up = +Z; heading 0 deg = north, 90 deg = east. Sets `_drCourseDeg` to the
 * arc's instantaneous end course on every path.
 * Arc math adapted from skylight (https://github.com/cpaczek/skylight, MIT).
 */

export function extrapolateFix(
  flightState,
  fix,
  info,
  dt,
  out,
  turnRateDps = 0,
) {
  const speed = Number.isFinite(fix.velocity)
    ? fix.velocity
    : (info && info.velocity) || 0;
  const heading = Number.isFinite(fix.track)
    ? fix.track
    : (info && info.true_track) || 0;
  flightState._drSpeedMps = speed;
  flightState._drCourseHold = speed < COURSE_HOLD_SPEED_MPS;
  flightState._drExtrapolating = true;
  if (speed === 0 || dt === 0) {
    flightState._drCourseDeg = heading;
    return Cesium.Cartesian3.clone(fix.position, out);
  }
  // Constant-rate-turn arc (straight line when turnRateDps ≈ 0) — a plane in a
  // standard-rate turn is ~90° of arc wrong per 30 s if extrapolated straight.
  arcOffsetEnu(speed, heading, turnRateDps, dt, flightState._scratchArc);
  flightState._drCourseDeg = flightState._scratchArc.endCourseDeg;
  Cesium.Cartesian3.fromElements(
    flightState._scratchArc.east,
    flightState._scratchArc.north,
    0,
    flightState._scratchOffset,
  );
  let frame = fixFrames.get(fix);
  if (!frame) {
    frame = {
      position: new Cesium.Cartesian3(),
      matrix: new Cesium.Matrix4(),
    };
    fixFrames.set(fix, frame);
  }
  if (!frame.valid || !Cesium.Cartesian3.equals(frame.position, fix.position)) {
    Cesium.Transforms.eastNorthUpToFixedFrame(
      fix.position,
      Cesium.Ellipsoid.WGS84,
      frame.matrix,
    );
    Cesium.Cartesian3.clone(fix.position, frame.position);
    frame.valid = true;
  }
  return Cesium.Matrix4.multiplyByPoint(
    frame.matrix,
    flightState._scratchOffset,
    out,
  );
}

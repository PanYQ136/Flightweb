/**
 * @module trailPath
 * @description Smooth track-history geometry for the followed aircraft.
 *
 * The feed hands us sparse fixes (15–60 s apart). Drawing those fixes as a
 * polyline gives the owner's "one segment at a time" look: every poll adds a
 * long straight chord, and the two-point head segment is a straight guess that
 * gets replaced when the next fix lands. This module turns the same real fixes
 * into one continuous cubic-Hermite path:
 *
 *  - every fix carries its own time, track and speed; the path passes through
 *    every fix (no invented waypoints);
 *  - the segment tangent follows the reported track, so a turn is rounded in
 *    the aircraft's actual direction instead of being corner-cut;
 *  - altitude uses the fix's vertical rate, clamped so the curve cannot
 *    overshoot through the ground;
 *  - the body is clipped at the delayed display clock, and the head is sampled
 *    from the same curve, so a fix crossing from "head target" to "history"
 *    does not change the visible line.
 *
 * Pure geometry only: no Cesium viewer, no DOM, no network.
 */
import * as Cesium from 'cesium';

const DEG = Math.PI / 180;

/** Maximum rendered body points for one trail. At the 30 s live poll, 6,000
 *  fixes cover ~50 h; the cap exists only to bound pathological inputs. */
export const TRAIL_BODY_MAX_POINTS = 6000;
/** Maximum samples in the dynamic head curve. */
export const TRAIL_HEAD_MAX_POINTS = 128;
/** No time clipping: a tracked flight's visible body runs from its first known
 *  fix (takeoff/origin) through the delayed display clock. */
export const TRAIL_WINDOW_SEC = Number.POSITIVE_INFINITY;

const MIN_FIX_DISTANCE_M = 0.05;
const MIN_SEGMENT_DISTANCE_M = 0.5;
const MAX_STEPS_PER_SEGMENT = 240;
/** Only the stretch near the aircraft gets dense Hermite sampling. Older
 *  whole-flight history keeps one sample per real fix; at the 30 s poll that is
 *  already several kilometres apart, and re-densifying thousands of old fixes
 *  on every poll created a 60+ ms geometry rebuild for no visible gain. */
const DENSIFY_HISTORY_M = 40_000;
const HEAD_SPACING_M = 25;
const HEAD_CLUSTER_POWER = 1.5;
/** Segments longer than this apply ellipsoidal height correction so ArcType.NONE never chords through the globe. */
const LONG_LEG_ELLIPSOID_M = 5000;
/** Max chord length for long segments under ArcType.NONE (2 km -> <8 cm Earth curvature sagitta). */
const MAX_NONE_CHORD_M = 2000;
/** Cap for locally derived backfill tangents relative to their own chord. */
const MAX_DERIVED_TANGENT_DEV_DEG = 60;

// Module-level scratch objects for synchronous _segmentSamples (avoids per-segment / per-frame GC).
const _scratchFrame = new Cesium.Matrix4();
const _scratchInv = new Cesium.Matrix4();
const _scratchLocalB = new Cesium.Cartesian3();
const _scratchM0 = new Cesium.Cartesian3();
const _scratchM1 = new Cesium.Cartesian3();
const _scratchLocal = new Cesium.Cartesian3();
const _scratchCartoA = new Cesium.Cartographic();
const _scratchCartoB = new Cesium.Cartographic();
const _scratchCartoP = new Cesium.Cartographic();

/**
 * @typedef {object} TrailFix
 * @property {number} timeSec Epoch seconds from the feed fix (not receipt time).
 * @property {Cesium.Cartesian3} position Fix position (ECEF).
 * @property {number|null} trackDeg Reported true track, degrees clockwise from north.
 * @property {number|null} speedMps Reported ground speed.
 * @property {number|null} verticalRateMps Reported vertical rate.
 */

/**
 * Choose dynamic head sampling parameters from camera-to-aircraft distance.
 * @param {number|null|undefined} cameraDistanceM
 * @returns {{spacingM: number, maxPoints: number}}
 */
export function headSamplingForDistance(cameraDistanceM) {
  if (!Number.isFinite(cameraDistanceM) || cameraDistanceM < 0) {
    return { spacingM: HEAD_SPACING_M, maxPoints: TRAIL_HEAD_MAX_POINTS };
  }
  if (cameraDistanceM <= 2_500) return { spacingM: 12, maxPoints: 128 };
  if (cameraDistanceM <= 20_000) return { spacingM: 25, maxPoints: 96 };
  if (cameraDistanceM <= 150_000) return { spacingM: 75, maxPoints: 48 };
  return { spacingM: 220, maxPoints: 24 };
}

/**
 * Normalize one fix into the renderer's owned shape. Returns null for a fix
 * without a usable position/time.
 * @param {object} fix
 * @returns {TrailFix|null}
 */
export function normalizeTrailFix(fix) {
  if (!fix?.position) return null;
  const timeSec = Number(fix.timeSec);
  const { x, y, z } = fix.position;
  if (
    !Number.isFinite(timeSec) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  )
    return null;
  return {
    timeSec,
    position: Cesium.Cartesian3.clone(fix.position),
    trackDeg: Number.isFinite(fix.trackDeg) ? fix.trackDeg : null,
    speedMps:
      Number.isFinite(fix.speedMps) && fix.speedMps >= 0 ? fix.speedMps : null,
    verticalRateMps: Number.isFinite(fix.verticalRateMps)
      ? fix.verticalRateMps
      : null,
  };
}

/**
 * Sort, clone and de-duplicate a fix list. Same-time fixes keep the later
 * entry; near-identical consecutive positions are dropped.
 * @param {Array<object>} fixes
 * @returns {TrailFix[]}
 */
export function normalizeTrailFixes(fixes) {
  const normalized = [];
  for (const fix of Array.isArray(fixes) ? fixes : []) {
    const next = normalizeTrailFix(fix);
    if (next) normalized.push(next);
  }
  normalized.sort((a, b) => a.timeSec - b.timeSec);
  const out = [];
  for (const fix of normalized) {
    const last = out[out.length - 1];
    if (last) {
      const dt = fix.timeSec - last.timeSec;
      if (dt <= 1e-6) {
        out[out.length - 1] = fix;
        continue;
      }
      if (
        Cesium.Cartesian3.distanceSquared(last.position, fix.position) <
        MIN_FIX_DISTANCE_M * MIN_FIX_DISTANCE_M
      )
        continue;
    }
    out.push(fix);
  }
  return out;
}

/**
 * Last fix at or before a display time. `fixes` must be time-sorted (the
 * tracking layer keeps them normalized).
 * @param {TrailFix[]} fixes
 * @param {number} timeSec
 * @returns {TrailFix|null}
 */
export function trailFixAtOrBefore(fixes, timeSec) {
  if (!Array.isArray(fixes) || !fixes.length || !Number.isFinite(timeSec))
    return null;
  let lo = 0;
  let hi = fixes.length - 1;
  let answer = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fixes[mid].timeSec <= timeSec) {
      answer = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return answer >= 0 ? fixes[answer] : null;
}

/**
 * Build the static (history) part of the trail, clipped at the delayed display
 * clock. By default it keeps the entire current flight, from its first known
 * fix to that clock; callers may pass a finite `windowSec` to opt into a
 * shorter visible history.
 *
 * A whole-flight /tracks backfill can span hours and thousands of fixes. The
 * render array is decimated to TRAIL_BODY_MAX_POINTS after tiered densification,
 * preserving the first and last fix, so the origin never gets cut away.
 *
 * `endTrackDeg` lets the caller pin the tangent of the final history segment
 * to the aircraft's displayed course. Without it the last segment follows the
 * previous fix's reported track, which can lag the model by tens of degrees in
 * a turn (the owner's "nose 90° across the trail" report). The head curve
 * already starts from this fix, so aligning its tangent removes the visible
 * kink at the aircraft without altering older history.
 *
 * @param {Array<object>|TrailFix[]} fixes
 * @param {number} displayTimeSec Delayed display time (epoch seconds).
 * @param {{maxPoints?: number, windowSec?: number, normalized?: boolean,
 *   endTrackDeg?: number|null}} [options]
 * @returns {{positions: Cesium.Cartesian3[], endFix: TrailFix|null, endIndex: number}}
 */
export function buildTrailBody(fixes, displayTimeSec, options = {}) {
  const ordered =
    options.normalized && Array.isArray(fixes)
      ? fixes
      : normalizeTrailFixes(fixes);
  const endIndex = _indexAtOrBefore(ordered, displayTimeSec);
  if (endIndex < 0) return { positions: [], endFix: null, endIndex: -1 };
  const windowSec = Number.isFinite(options.windowSec)
    ? Math.max(0, options.windowSec)
    : TRAIL_WINDOW_SEC;
  const startTimeSec = displayTimeSec - windowSec;
  let startIndex = 0;
  while (startIndex < endIndex && ordered[startIndex].timeSec < startTimeSec)
    startIndex += 1;
  const body = ordered.slice(startIndex, endIndex + 1);
  const endTrackDeg = Number.isFinite(options.endTrackDeg)
    ? options.endTrackDeg
    : null;
  if (endTrackDeg != null && body.length > 1) {
    // Pin only the tangent at the aircraft. Older segments keep their own
    // reported track, so the history still reads as the flown path; the final
    // chord turns toward the nose over the last fix interval instead of
    // meeting the model at a hard angle.
    body[body.length - 1] = {
      ...body[body.length - 1],
      trackDeg: endTrackDeg,
    };
  }
  const maxPoints = Math.max(
    2,
    Math.floor(options.maxPoints ?? TRAIL_BODY_MAX_POINTS),
  );
  if (body.length === 1) {
    return {
      positions: [Cesium.Cartesian3.clone(body[0].position)],
      heights: [_geodeticHeight(body[0].position)],
      endFix: body[0],
      endIndex,
    };
  }
  const positions = _smoothFixPath(body, maxPoints);
  return {
    // Per-point geodetic height, index-aligned with `positions`. Trail
    // colouring uses it; geometry consumers ignore it. One pass over the
    // final point list (~400 iterations at poll cadence) is cheaper and far
    // less invasive than threading heights through every densify/decimate
    // branch of the path builder.
    heights: positions.map(_geodeticHeight),
    positions,
    endFix: body[body.length - 1],
    endIndex,
  };
}

/** Geodetic height of a Cartesian3; 0 for anything unreadable. */
function _geodeticHeight(position) {
  const carto = Cesium.Cartographic.fromCartesian(
    position,
    undefined,
    _scratchCartoP,
  );
  const h = carto && Number.isFinite(carto.height) ? carto.height : 0;
  _scratchCartoP.height = 0;
  return h;
}

/**
 * Build the dynamic head as a short cubic curve from the last body fix to the
 * aircraft's current rendered trail anchor. The caller still applies the model
 * envelope trim before calling; this function only shapes the line.
 *
 * @param {Cesium.Cartesian3} startPosition
 * @param {Cesium.Cartesian3} endPosition
 * @param {{startTrackDeg?: number|null, endTrackDeg?: number|null,
 *   speedMps?: number|null, verticalRateMps?: number|null,
 *   spacingM?: number, maxPoints?: number, cameraDistanceM?: number|null,
 *   clusterPower?: number, out?: Cesium.Cartesian3[]}} [options]
 * @returns {Cesium.Cartesian3[]}
 */
export function buildTrailHead(startPosition, endPosition, options = {}) {
  if (!startPosition || !endPosition) return [];
  const chord = Cesium.Cartesian3.distance(startPosition, endPosition);
  if (!(chord >= MIN_SEGMENT_DISTANCE_M)) return [];
  const adaptive = headSamplingForDistance(options.cameraDistanceM);
  const maxPoints = Math.max(
    2,
    Math.min(
      TRAIL_HEAD_MAX_POINTS,
      Math.floor(options.maxPoints ?? adaptive.maxPoints),
    ),
  );
  const spacing = Math.max(10, options.spacingM ?? adaptive.spacingM);
  const steps = _clamp(Math.ceil(chord / spacing), 4, maxPoints - 1);
  const clusterPower =
    Number.isFinite(options.clusterPower) && options.clusterPower >= 1
      ? options.clusterPower
      : HEAD_CLUSTER_POWER;
  const speed =
    Number.isFinite(options.speedMps) && options.speedMps >= 0
      ? options.speedMps
      : chord;
  const a = {
    timeSec: 0,
    position: startPosition,
    trackDeg: Number.isFinite(options.startTrackDeg)
      ? options.startTrackDeg
      : null,
    speedMps: speed,
    verticalRateMps: Number.isFinite(options.verticalRateMps)
      ? options.verticalRateMps
      : null,
  };
  const b = {
    timeSec: 1,
    position: endPosition,
    trackDeg: Number.isFinite(options.endTrackDeg)
      ? options.endTrackDeg
      : a.trackDeg,
    speedMps: speed,
    verticalRateMps: a.verticalRateMps,
  };
  return _segmentSamples(a, b, steps, clusterPower, options.out ?? null);
}

/** Binary search, no sorting. */
function _indexAtOrBefore(fixes, timeSec) {
  if (!fixes.length || !Number.isFinite(timeSec)) return -1;
  let lo = 0;
  let hi = fixes.length - 1;
  let answer = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fixes[mid].timeSec <= timeSec) {
      answer = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return answer;
}

function _normalizeDeg(deg) {
  return ((deg % 360) + 360) % 360;
}

function _signedAngleDiffDeg(targetDeg, baseDeg) {
  return ((targetDeg - baseDeg + 540) % 360) - 180;
}

function _angleDiffDeg(a, b) {
  return Math.abs(_signedAngleDiffDeg(a, b));
}

function _clampTrackToChord(trackDeg, chordDeg, maxDeviationDeg = 60) {
  if (!Number.isFinite(trackDeg) || !Number.isFinite(chordDeg)) return chordDeg;
  const diff = _signedAngleDiffDeg(trackDeg, chordDeg);
  if (Math.abs(diff) <= maxDeviationDeg) return _normalizeDeg(trackDeg);
  return _normalizeDeg(chordDeg + Math.sign(diff) * maxDeviationDeg);
}

function _averageHeadingDeg(degA, degB) {
  const radA = degA * DEG;
  const radB = degB * DEG;
  const x = Math.sin(radA) + Math.sin(radB);
  const y = Math.cos(radA) + Math.cos(radB);
  if (x * x + y * y < 1e-8) return _normalizeDeg(degA);
  return _normalizeDeg(Math.atan2(x, y) / DEG);
}

function _chordCourseBetween(a, b) {
  const frame = Cesium.Transforms.eastNorthUpToFixedFrame(
    a.position,
    Cesium.Ellipsoid.WGS84,
    _scratchFrame,
  );
  const inverse = Cesium.Matrix4.inverseTransformation(frame, _scratchInv);
  const localB = Cesium.Matrix4.multiplyByPoint(
    inverse,
    b.position,
    _scratchLocalB,
  );
  return _normalizeDeg(Math.atan2(localB.x, localB.y) / DEG);
}

/**
 * Resolve a tangent for every fix. Reported tracks win; backfill fixes
 * without a track get the vector average of their adjacent chord courses.
 * Returns the chord array too so _smoothFixPath does not recompute ENU frames.
 */
function _deriveTracks(fixes) {
  const n = fixes.length;
  const tracks = new Array(n);
  const isDerived = new Uint8Array(n);
  const chords = new Array(Math.max(0, n - 1));
  if (n === 0) return { tracks, isDerived, chords };
  if (n === 1) {
    if (Number.isFinite(fixes[0].trackDeg)) {
      tracks[0] = _normalizeDeg(fixes[0].trackDeg);
    } else {
      tracks[0] = 0;
      isDerived[0] = 1;
    }
    return { tracks, isDerived, chords };
  }
  for (let i = 0; i < n - 1; i += 1) {
    chords[i] = _chordCourseBetween(fixes[i], fixes[i + 1]);
  }
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(fixes[i].trackDeg)) {
      tracks[i] = _normalizeDeg(fixes[i].trackDeg);
    } else if (i === 0) {
      tracks[i] = chords[0];
      isDerived[i] = 1;
    } else if (i === n - 1) {
      tracks[i] = chords[n - 2];
      isDerived[i] = 1;
    } else {
      tracks[i] = _averageHeadingDeg(chords[i - 1], chords[i]);
      isDerived[i] = 1;
    }
  }
  return { tracks, isDerived, chords };
}

/**
 * Densify a sorted fix path in distance tiers: tight near the aircraft, with
 * extra Hermite samples on old turning segments where reports lack tangents.
 */
function _smoothFixPath(fixes, maxPoints) {
  if (!Array.isArray(fixes) || fixes.length === 0) return [];
  if (fixes.length === 1) return [Cesium.Cartesian3.clone(fixes[0].position)];

  const cumulative = new Array(fixes.length);
  cumulative[0] = 0;
  for (let i = 1; i < fixes.length; i++) {
    cumulative[i] =
      cumulative[i - 1] +
      Cesium.Cartesian3.distance(fixes[i - 1].position, fixes[i].position);
  }
  const total = cumulative[cumulative.length - 1];
  const { tracks, isDerived, chords } = _deriveTracks(fixes);
  // Keep the dense 40 km head exact and only thin the older history. The old
  // whole-array decimation could drop the freshly densified turn samples when
  // a long flight crossed the point cap, making the line near the aircraft
  // coarser than the history behind it.
  const historyOut = [Cesium.Cartesian3.clone(fixes[0].position)];
  const historyProtected = new Set([0]);
  const headOut = [];
  for (let i = 0; i < fixes.length - 1; i++) {
    const chord = cumulative[i + 1] - cumulative[i];
    if (chord < MIN_SEGMENT_DISTANCE_M) continue;
    const distanceFromHead = total - cumulative[i + 1];
    const isHistory = distanceFromHead > DENSIFY_HISTORY_M;
    const spacing = _spacingForDistanceFromHead(distanceFromHead);

    let steps;
    let trackOverrideA = null;
    let trackOverrideB = null;
    if (isHistory) {
      const chordDeg = chords[i];
      const trackA = isDerived[i]
        ? _clampTrackToChord(tracks[i], chordDeg, MAX_DERIVED_TANGENT_DEV_DEG)
        : tracks[i];
      const trackB = isDerived[i + 1]
        ? _clampTrackToChord(
            tracks[i + 1],
            chordDeg,
            MAX_DERIVED_TANGENT_DEV_DEG,
          )
        : tracks[i + 1];
      const turnDeg = _angleDiffDeg(trackA, trackB);
      steps = turnDeg >= 90 ? 4 : turnDeg >= 45 ? 3 : turnDeg >= 15 ? 2 : 1;
      trackOverrideA = trackA;
      trackOverrideB = trackB;
    } else {
      steps = _clamp(Math.ceil(chord / spacing), 1, MAX_STEPS_PER_SEGMENT);
    }

    const samples = _segmentSamples(
      fixes[i],
      fixes[i + 1],
      steps,
      1,
      null,
      trackOverrideA,
      trackOverrideB,
    );
    const target = isHistory ? historyOut : headOut;
    if (isHistory && steps > 1) historyProtected.add(target.length - 1);
    for (let j = 1; j < samples.length; j++) target.push(samples[j]);
    if (isHistory && steps > 1) historyProtected.add(target.length - 1);
  }
  // Reserve the head first, then give the rest of the budget to history. A
  // caller that opts into a tiny maxPoints still gets a hard cap after the
  // final merge; the default 6,000-point budget leaves the whole head intact.
  const headBudget =
    headOut.length > 0
      ? Math.min(headOut.length, Math.max(2, maxPoints - 1))
      : 0;
  const thinnedHead =
    headOut.length > headBudget ? _decimate(headOut, headBudget) : headOut;
  const historyBudget = Math.max(2, maxPoints - thinnedHead.length);
  const thinnedHistory =
    historyOut.length > historyBudget
      ? _decimatePreserving(historyOut, historyBudget, historyProtected)
      : historyOut;
  let out = thinnedHistory.concat(thinnedHead);
  if (out.length < 2) out.push(Cesium.Cartesian3.clone(fixes[0].position));
  if (out.length > maxPoints) out = _decimate(out, maxPoints);
  return out;
}

function _spacingForDistanceFromHead(distanceM) {
  if (distanceM <= 3_000) return 20;
  if (distanceM <= 15_000) return 60;
  if (distanceM <= 50_000) return 150;
  return 300;
}

/**
 * Sample one cubic-Hermite segment in the ENU frame of its first endpoint.
 * Short legs (<= 5 km) stay pure ENU; long/backfill legs apply ellipsoidal
 * altitude correction and enforce <= 2 km chords so ArcType.NONE never
 * tunnels through the globe.
 */
function _segmentSamples(
  a,
  b,
  steps,
  clusterPower = 1,
  outPool = null,
  trackOverrideA = null,
  trackOverrideB = null,
) {
  const chord = Cesium.Cartesian3.distance(a.position, b.position);
  if (!(chord >= MIN_SEGMENT_DISTANCE_M)) {
    if (outPool) {
      outPool[0] = Cesium.Cartesian3.clone(a.position, outPool[0]);
      outPool.length = 1;
      return outPool;
    }
    return [Cesium.Cartesian3.clone(a.position)];
  }

  const isLongLeg = chord > LONG_LEG_ELLIPSOID_M;
  const effectiveSteps = isLongLeg
    ? Math.max(
        steps,
        Math.min(MAX_STEPS_PER_SEGMENT, Math.ceil(chord / MAX_NONE_CHORD_M)),
      )
    : steps;

  const frame = Cesium.Transforms.eastNorthUpToFixedFrame(
    a.position,
    Cesium.Ellipsoid.WGS84,
    _scratchFrame,
  );
  const inverse = Cesium.Matrix4.inverseTransformation(frame, _scratchInv);
  const localB = Cesium.Matrix4.multiplyByPoint(
    inverse,
    b.position,
    _scratchLocalB,
  );
  const dt = Math.max(1e-6, b.timeSec - a.timeSec);
  const chordCourseDeg = Math.atan2(localB.x, localB.y) / DEG;
  const trackA = Number.isFinite(trackOverrideA)
    ? trackOverrideA
    : Number.isFinite(a.trackDeg)
      ? a.trackDeg
      : chordCourseDeg;
  const trackB = Number.isFinite(trackOverrideB)
    ? trackOverrideB
    : Number.isFinite(b.trackDeg)
      ? b.trackDeg
      : trackA;
  const speedA = Number.isFinite(a.speedMps) ? a.speedMps : chord / dt;
  const speedB = Number.isFinite(b.speedMps) ? b.speedMps : chord / dt;
  const horizontalA = _clamp(speedA * dt, chord * 0.1, chord * 0.9);
  const horizontalB = _clamp(speedB * dt, chord * 0.1, chord * 0.9);

  let cartoA = null;
  let dh = 0;
  let vz0 = 0;
  let vz1 = 0;
  if (isLongLeg) {
    cartoA = Cesium.Ellipsoid.WGS84.cartesianToCartographic(
      a.position,
      _scratchCartoA,
    );
    const cartoB = Cesium.Ellipsoid.WGS84.cartesianToCartographic(
      b.position,
      _scratchCartoB,
    );
    dh = cartoB.height - cartoA.height;
    vz0 = _verticalTangent(a, dh, dt);
    vz1 = _verticalTangent(b, dh, dt);
  }

  _scratchM0.x = Math.sin(trackA * DEG) * horizontalA;
  _scratchM0.y = Math.cos(trackA * DEG) * horizontalA;
  _scratchM0.z = _verticalTangent(a, localB.z, dt);
  _scratchM1.x = Math.sin(trackB * DEG) * horizontalB;
  _scratchM1.y = Math.cos(trackB * DEG) * horizontalB;
  _scratchM1.z = _verticalTangent(b, localB.z, dt);

  const count = effectiveSteps + 1;
  const out = outPool || new Array(count);
  for (let i = 0; i <= effectiveSteps; i++) {
    if (i === 0) {
      out[0] = Cesium.Cartesian3.clone(
        a.position,
        outPool ? out[0] : undefined,
      );
      continue;
    }
    if (i === effectiveSteps) {
      out[i] = Cesium.Cartesian3.clone(
        b.position,
        outPool ? out[i] : undefined,
      );
      continue;
    }
    const rawT = i / effectiveSteps;
    const t = clusterPower > 1 ? 1 - Math.pow(1 - rawT, clusterPower) : rawT;
    const t2 = t * t;
    const t3 = t2 * t;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    _scratchLocal.x = h10 * _scratchM0.x + h01 * localB.x + h11 * _scratchM1.x;
    _scratchLocal.y = h10 * _scratchM0.y + h01 * localB.y + h11 * _scratchM1.y;
    _scratchLocal.z = h10 * _scratchM0.z + h01 * localB.z + h11 * _scratchM1.z;
    const target = outPool
      ? (out[i] ??= new Cesium.Cartesian3())
      : new Cesium.Cartesian3();
    Cesium.Matrix4.multiplyByPoint(frame, _scratchLocal, target);
    if (isLongLeg) {
      const cartoP = Cesium.Ellipsoid.WGS84.cartesianToCartographic(
        target,
        _scratchCartoP,
      );
      const h = cartoA.height + h10 * vz0 + h01 * dh + h11 * vz1;
      Cesium.Cartesian3.fromRadians(
        cartoP.longitude,
        cartoP.latitude,
        h,
        Cesium.Ellipsoid.WGS84,
        target,
      );
    }
    out[i] = target;
  }
  if (outPool) out.length = count;
  return out;
}

function _verticalTangent(fix, dz, dt) {
  const rate = Number.isFinite(fix.verticalRateMps)
    ? fix.verticalRateMps
    : dz / dt;
  const limit = Math.abs(dz) * 3 + 1;
  return _clamp(rate * dt, -limit, limit);
}

function _decimatePreserving(points, maxPoints, protectedSet) {
  const n = points.length;
  if (n <= maxPoints || n <= 2) return points.slice();
  if (maxPoints <= 2) return [points[0], points[n - 1]];

  const mustKeep = [0];
  if (protectedSet && protectedSet.size > 0) {
    for (let i = 1; i < n - 1; i += 1) {
      if (protectedSet.has(i)) mustKeep.push(i);
    }
  }
  mustKeep.push(n - 1);

  // When turn guards alone exceed the budget, thin the guards evenly rather
  // than overflowing maxPoints. Endpoints stay pinned.
  if (mustKeep.length >= maxPoints) {
    const out = [points[0]];
    const innerBudget = maxPoints - 2;
    const innerCount = mustKeep.length - 2;
    for (let k = 0; k < innerBudget; k += 1) {
      const idxInMust =
        1 + Math.round((k * (innerCount - 1)) / Math.max(1, innerBudget - 1));
      out.push(points[mustKeep[idxInMust]]);
    }
    out.push(points[n - 1]);
    return out;
  }

  const keepSet = new Set(mustKeep);
  const remaining = maxPoints - keepSet.size;
  if (remaining > 0) {
    const step = (n - 1) / (remaining + 1);
    for (let k = 1; k <= remaining; k += 1) {
      let idx = Math.round(k * step);
      while (keepSet.has(idx) && idx < n - 1) idx += 1;
      if (idx < n - 1) keepSet.add(idx);
    }
  }
  const sorted = Array.from(keepSet).sort((a, b) => a - b);
  return sorted.map((i) => points[i]);
}

function _decimate(points, maxPoints) {
  if (points.length <= maxPoints) return points;
  const out = [];
  const stride = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    out.push(points[Math.round(i * stride)]);
  }
  out[0] = points[0];
  out[out.length - 1] = points[points.length - 1];
  return out;
}

function _clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

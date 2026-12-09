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

/** Maximum rendered body points for one trail (spacing tiers normally stay far below). */
export const TRAIL_BODY_MAX_POINTS = 3000;
/** Maximum samples in the dynamic head curve (50 m spacing up to ~9.5 km). */
export const TRAIL_HEAD_MAX_POINTS = 192;
/** Visible body history: only the last 10 minutes of real fixes. */
export const TRAIL_WINDOW_SEC = 600;

const MIN_FIX_DISTANCE_M = 0.05;
const MIN_SEGMENT_DISTANCE_M = 0.5;
const MAX_STEPS_PER_SEGMENT = 240;
const HEAD_SPACING_M = 50;

/**
 * @typedef {object} TrailFix
 * @property {number} timeSec Epoch seconds from the feed fix (not receipt time).
 * @property {Cesium.Cartesian3} position Fix position (ECEF).
 * @property {number|null} trackDeg Reported true track, degrees clockwise from north.
 * @property {number|null} speedMps Reported ground speed.
 * @property {number|null} verticalRateMps Reported vertical rate.
 */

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
 * clock and to the last TRAIL_WINDOW_SEC. The returned endFix is the anchor the
 * dynamic head starts from.
 *
 * A whole-flight /tracks backfill can span hours; painting all of it at a 40 m
 * near-field spacing overflows the point budget and decimation then leaves
 * kilometre-long chords. The delivered trail is the recent window only.
 *
 * @param {Array<object>|TrailFix[]} fixes
 * @param {number} displayTimeSec Delayed display time (epoch seconds).
 * @param {{maxPoints?: number, windowSec?: number}} [options]
 * @returns {{positions: Cesium.Cartesian3[], endFix: TrailFix|null, endIndex: number}}
 */
export function buildTrailBody(fixes, displayTimeSec, options = {}) {
  const ordered = normalizeTrailFixes(fixes);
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
  const maxPoints = Math.max(
    2,
    Math.floor(options.maxPoints ?? TRAIL_BODY_MAX_POINTS),
  );
  if (body.length === 1) {
    return {
      positions: [Cesium.Cartesian3.clone(body[0].position)],
      endFix: body[0],
      endIndex,
    };
  }
  return {
    positions: _smoothFixPath(body, maxPoints),
    endFix: body[body.length - 1],
    endIndex,
  };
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
 *   spacingM?: number, maxPoints?: number}} [options]
 * @returns {Cesium.Cartesian3[]}
 */
export function buildTrailHead(startPosition, endPosition, options = {}) {
  if (!startPosition || !endPosition) return [];
  const chord = Cesium.Cartesian3.distance(startPosition, endPosition);
  if (!(chord >= MIN_SEGMENT_DISTANCE_M)) return [];
  const maxPoints = Math.max(
    2,
    Math.min(
      TRAIL_HEAD_MAX_POINTS,
      Math.floor(options.maxPoints ?? TRAIL_HEAD_MAX_POINTS),
    ),
  );
  const spacing = Math.max(10, options.spacingM ?? HEAD_SPACING_M);
  const steps = _clamp(Math.ceil(chord / spacing), 4, maxPoints - 1);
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
  return _segmentSamples(a, b, steps);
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

/**
 * Densify a sorted fix path in distance tiers: tight near the aircraft, loose
 * far behind. The tiers are distance-from-head, so the visible end stays
 * smooth even when the whole history is long.
 */
function _smoothFixPath(fixes, maxPoints) {
  const cumulative = new Array(fixes.length);
  cumulative[0] = 0;
  for (let i = 1; i < fixes.length; i++) {
    cumulative[i] =
      cumulative[i - 1] +
      Cesium.Cartesian3.distance(fixes[i - 1].position, fixes[i].position);
  }
  const total = cumulative[cumulative.length - 1];
  const out = [Cesium.Cartesian3.clone(fixes[0].position)];
  for (let i = 0; i < fixes.length - 1; i++) {
    const chord = cumulative[i + 1] - cumulative[i];
    if (chord < MIN_SEGMENT_DISTANCE_M) continue;
    const distanceFromHead = total - cumulative[i + 1];
    const spacing = _spacingForDistanceFromHead(distanceFromHead);
    const steps = _clamp(Math.ceil(chord / spacing), 1, MAX_STEPS_PER_SEGMENT);
    const samples = _segmentSamples(fixes[i], fixes[i + 1], steps);
    for (let j = 1; j < samples.length; j++) out.push(samples[j]);
  }
  if (out.length < 2) out.push(Cesium.Cartesian3.clone(fixes[0].position));
  return _decimate(out, maxPoints);
}

function _spacingForDistanceFromHead(distanceM) {
  if (distanceM <= 5_000) return 40;
  if (distanceM <= 30_000) return 120;
  return 200;
}

/**
 * Sample one cubic-Hermite segment in the ENU frame of its first endpoint.
 * Using ENU avoids ECEF chord/altitude coupling over long legs; the frame
 * rotation over one poll interval is negligible.
 */
function _segmentSamples(a, b, steps) {
  const chord = Cesium.Cartesian3.distance(a.position, b.position);
  if (!(chord >= MIN_SEGMENT_DISTANCE_M))
    return [Cesium.Cartesian3.clone(a.position)];

  const frame = Cesium.Transforms.eastNorthUpToFixedFrame(
    a.position,
    Cesium.Ellipsoid.WGS84,
    new Cesium.Matrix4(),
  );
  const inverse = Cesium.Matrix4.inverseTransformation(
    frame,
    new Cesium.Matrix4(),
  );
  const localB = Cesium.Matrix4.multiplyByPoint(
    inverse,
    b.position,
    new Cesium.Cartesian3(),
  );
  const dt = Math.max(1e-6, b.timeSec - a.timeSec);
  const chordCourseDeg = Math.atan2(localB.x, localB.y) / DEG;
  const trackA = Number.isFinite(a.trackDeg) ? a.trackDeg : chordCourseDeg;
  const trackB = Number.isFinite(b.trackDeg) ? b.trackDeg : trackA;
  const speedA = Number.isFinite(a.speedMps) ? a.speedMps : chord / dt;
  const speedB = Number.isFinite(b.speedMps) ? b.speedMps : chord / dt;
  const horizontalA = _clamp(speedA * dt, chord * 0.1, chord * 0.9);
  const horizontalB = _clamp(speedB * dt, chord * 0.1, chord * 0.9);
  const m0 = new Cesium.Cartesian3(
    Math.sin(trackA * DEG) * horizontalA,
    Math.cos(trackA * DEG) * horizontalA,
    _verticalTangent(a, localB.z, dt),
  );
  const m1 = new Cesium.Cartesian3(
    Math.sin(trackB * DEG) * horizontalB,
    Math.cos(trackB * DEG) * horizontalB,
    _verticalTangent(b, localB.z, dt),
  );

  const out = [];
  for (let i = 0; i <= steps; i++) {
    if (i === 0) {
      out.push(Cesium.Cartesian3.clone(a.position));
      continue;
    }
    if (i === steps) {
      out.push(Cesium.Cartesian3.clone(b.position));
      continue;
    }
    const t = i / steps;
    const t2 = t * t;
    const t3 = t2 * t;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    const local = new Cesium.Cartesian3(
      h10 * m0.x + h01 * localB.x + h11 * m1.x,
      h10 * m0.y + h01 * localB.y + h11 * m1.y,
      h10 * m0.z + h01 * localB.z + h11 * m1.z,
    );
    out.push(
      Cesium.Matrix4.multiplyByPoint(frame, local, new Cesium.Cartesian3()),
    );
  }
  return out;
}

function _verticalTangent(fix, dz, dt) {
  const rate = Number.isFinite(fix.verticalRateMps)
    ? fix.verticalRateMps
    : dz / dt;
  const limit = Math.abs(dz) * 3 + 1;
  return _clamp(rate * dt, -limit, limit);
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

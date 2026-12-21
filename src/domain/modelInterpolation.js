// @ts-check
/**
 * Pure per-frame interpolation helpers for 3D fleet aircraft models.
 *
 * The fleet tick runs at 12.5 Hz (80 ms) to bound culling, clustering,
 * dead-reckoning, and ground-snap work across 427–7,000+ contacts. Between
 * ticks, visible 3D models (`model.show && model.ready`, excluding the tracked
 * aircraft) interpolate between the cached `[from, to]` sample pair so every
 * rendered frame advances position, heading, pitch, and roll smoothly at
 * display refresh rate without re-running dead-reckoning or terrain queries.
 */

function clamp01(t) {
  return t <= 0 ? 0 : t >= 1 ? 1 : t;
}

function norm360(deg) {
  return ((deg % 360) + 360) % 360;
}

function norm180(deg) {
  const n = norm360(deg);
  return n > 180 ? n - 360 : n;
}

export function lerpAngleDeg(fromDeg, toDeg, t) {
  return norm360(fromDeg + norm180(toDeg - fromDeg) * t);
}

/**
 * Evaluate the interpolated pose at `nowMs` for a cached 12.5 Hz sample.
 * Writes interpolated position into `outPos`.
 *
 * @param {object} sample
 * @param {number} nowMs
 * @param {{x:number, y:number, z:number}} [outPos]
 * @returns {{position: {x:number, y:number, z:number}, courseDeg: number, pitchDeg: number, rollDeg: number}}
 */
export function evaluateModelSample(
  sample,
  nowMs,
  outPos = { x: 0, y: 0, z: 0 },
) {
  const duration = sample.durationMs > 0 ? sample.durationMs : 80;
  const t = clamp01((nowMs - sample.sampleMs) / duration);
  const fp = sample.fromPos;
  const tp = sample.toPos;
  outPos.x = fp.x + (tp.x - fp.x) * t;
  outPos.y = fp.y + (tp.y - fp.y) * t;
  outPos.z = fp.z + (tp.z - fp.z) * t;
  return {
    position: outPos,
    courseDeg: lerpAngleDeg(sample.fromCourse, sample.toCourse, t),
    pitchDeg: sample.fromPitch + (sample.toPitch - sample.fromPitch) * t,
    rollDeg: sample.fromRoll + (sample.toRoll - sample.fromRoll) * t,
  };
}

/**
 * Roll over a contact's 12.5 Hz sample cache so `from*` starts at the exact
 * evaluated pose of the previous sample at `nowMs` (C0 continuous across ticks).
 */
export function rollModelSample(
  prevSample,
  nowMs,
  durationMs,
  toPos,
  toCourse,
  toPitch,
  toRoll,
  cloneCartesian,
) {
  if (!prevSample) {
    return {
      sampleMs: nowMs,
      durationMs,
      fromPos: cloneCartesian(toPos),
      toPos: cloneCartesian(toPos),
      fromCourse: toCourse,
      toCourse,
      fromPitch: toPitch,
      toPitch,
      fromRoll: toRoll,
      toRoll,
    };
  }
  const cur = evaluateModelSample(prevSample, nowMs, prevSample.fromPos);
  prevSample.toPos = cloneCartesian(toPos, prevSample.toPos);
  prevSample.sampleMs = nowMs;
  prevSample.durationMs = durationMs;
  prevSample.fromCourse = cur.courseDeg;
  prevSample.toCourse = toCourse;
  prevSample.fromPitch = cur.pitchDeg;
  prevSample.toPitch = toPitch;
  prevSample.fromRoll = cur.rollDeg;
  prevSample.toRoll = toRoll;
  return prevSample;
}

/**
 * Per-frame transform pass over ONLY live, visible, ready fleet 3D models.
 * Iterates the incrementally maintained `visibleSamples` map so the hot path
 * never scans every loaded model, and lazily drops entries whose model was
 * hidden / unloaded / became the tracked aircraft.
 */
export function stepVisibleFleetModels(
  visibleSamples,
  models,
  trackedIcao,
  nowMs,
  outPos,
  applyPose,
) {
  let updated = 0;
  for (const [icao24, sample] of visibleSamples) {
    if (icao24 === trackedIcao) {
      visibleSamples.delete(icao24);
      continue;
    }
    const model = models.get(icao24);
    if (!model || model.show !== true || !model.ready) {
      visibleSamples.delete(icao24);
      continue;
    }
    if (!sample) {
      visibleSamples.delete(icao24);
      continue;
    }
    const pose = evaluateModelSample(sample, nowMs, outPos);
    applyPose(icao24, model, pose);
    updated += 1;
  }
  return updated;
}

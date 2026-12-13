/**
 * Pure geometry for the tracked-trail scrub state machine.
 *
 * Kept free of Cesium and DOM so the hit test, path projection and camera
 * offset interpolation can be unit-tested in Node. The renderer owns pixels,
 * world positions and entities; this module only answers:
 *  - which trail segment is nearest to a screen point;
 *  - where along that segment the grab point sits;
 *  - what time/speed belongs to that path position;
 *  - how a camera offset interpolates without passing through the target.
 */

/**
 * Project a 2D point onto a polyline. Points are `{x, y, index}` in screen
 * space; `index` is the original path vertex so callers can recover the
 * matching world position. Returns the closest segment and its parameter,
 * or null when the polyline has fewer than two usable points.
 *
 * @param {{x: number, y: number}} point
 * @param {Array<{x: number, y: number, index: number}>} screenPoints
 * @returns {{index: number, t: number, x: number, y: number, distancePx: number}|null}
 */
export function projectToPolyline(point, screenPoints) {
  const px = Number(point?.x);
  const py = Number(point?.y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  if (!Array.isArray(screenPoints) || screenPoints.length < 2) return null;

  let best = null;
  for (let i = 0; i < screenPoints.length - 1; i += 1) {
    const a = screenPoints[i];
    const b = screenPoints[i + 1];
    if (
      !Number.isFinite(a?.x) ||
      !Number.isFinite(a?.y) ||
      !Number.isFinite(b?.x) ||
      !Number.isFinite(b?.y)
    ) {
      continue;
    }
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSq = dx * dx + dy * dy;
    const t =
      lengthSq > 1e-9
        ? Math.min(
            1,
            Math.max(0, ((px - a.x) * dx + (py - a.y) * dy) / lengthSq),
          )
        : 0;
    const x = a.x + dx * t;
    const y = a.y + dy * t;
    const ex = px - x;
    const ey = py - y;
    const distanceSq = ex * ex + ey * ey;
    if (!best || distanceSq < best.distanceSq) {
      best = {
        index: Number.isFinite(a.index) ? a.index : i,
        nextIndex: Number.isFinite(b.index) ? b.index : i + 1,
        t,
        x,
        y,
        distanceSq,
      };
    }
  }
  if (!best) return null;
  return {
    index: best.index,
    nextIndex: best.nextIndex,
    t: best.t,
    x: best.x,
    y: best.y,
    distancePx: Math.sqrt(best.distanceSq),
  };
}

/**
 * Clamp a projection to the nearest usable segment. Used when the pointer
 * leaves the line during a drag: the grab point must stay on the line, so the
 * caller still asks for the nearest path position rather than rejecting the
 * move.
 *
 * @param {{x: number, y: number}} point
 * @param {Array<{x: number, y: number, index: number}>} screenPoints
 * @param {number} [maxDistancePx=Infinity]
 */
export function projectWithin(point, screenPoints, maxDistancePx = Infinity) {
  const hit = projectToPolyline(point, screenPoints);
  if (!hit) return null;
  if (Number.isFinite(maxDistancePx) && hit.distancePx > maxDistancePx)
    return null;
  return hit;
}

/** Linear interpolation between two numbers, clamped at both ends. */
export function lerpNumber(a, b, t) {
  const from = Number(a);
  const to = Number(b);
  const u = Math.min(1, Math.max(0, Number(t) || 0));
  if (!Number.isFinite(from)) return Number.isFinite(to) ? to : 0;
  if (!Number.isFinite(to)) return from;
  return from + (to - from) * u;
}

/**
 * Value at a fractional path vertex (`index` + `t`). `times`/`speeds` are
 * index-aligned with the world path; missing entries return null rather than
 * fabricating a timestamp.
 *
 * @param {number} index
 * @param {number} t
 * @param {Array<number|null>} values
 * @returns {number|null}
 */
export function valueAlongPath(index, t, values, nextIndex = null) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const i = Math.max(0, Math.min(values.length - 1, Math.floor(index)));
  const requested = nextIndex == null ? null : Number(nextIndex);
  const j =
    requested != null && Number.isFinite(requested)
      ? Math.max(0, Math.min(values.length - 1, Math.floor(requested)))
      : Math.min(values.length - 1, i + 1);
  const rawA = values[i];
  const rawB = values[j];
  const a = typeof rawA === 'number' && Number.isFinite(rawA) ? rawA : null;
  const b = typeof rawB === 'number' && Number.isFinite(rawB) ? rawB : null;
  if (a != null && b != null) return lerpNumber(a, b, t);
  if (a != null) return a;
  if (b != null) return b;
  for (let k = i - 1; k >= 0; k -= 1) {
    const value = values[k];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  for (let k = i + 1; k < values.length; k += 1) {
    const value = values[k];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * Nearest fix metadata for each rendered path vertex.
 *
 * The rendered path is densified/decimated from the fix list, so it has no
 * one-to-one timestamp. A monotonic nearest-fix walk assigns the closest fix
 * time/speed to every output vertex in O(points + fixes), preserving the
 * actual stop/climb timing better than a global path-length fraction.
 *
 * @param {Array<{x: number, y: number, z: number}>} positions
 * @param {Array<{position: {x: number, y: number, z: number}, timeSec: number,
 *   speedMps?: number|null}>} fixes
 * @returns {{times: Array<number|null>, speeds: Array<number|null>}}
 */
export function nearestFixMetadata(positions, fixes) {
  const n = Array.isArray(positions) ? positions.length : 0;
  const times = new Array(n).fill(null);
  const speeds = new Array(n).fill(null);
  if (n === 0 || !Array.isArray(fixes) || fixes.length === 0)
    return { times, speeds };
  let fixIndex = 0;
  for (let i = 0; i < n; i += 1) {
    const p = positions[i];
    if (!p) continue;
    while (fixIndex < fixes.length - 1) {
      const current = fixes[fixIndex]?.position;
      const next = fixes[fixIndex + 1]?.position;
      if (!next) break;
      const dCurrent =
        (p.x - current.x) ** 2 +
        (p.y - current.y) ** 2 +
        (p.z - current.z) ** 2;
      const dNext =
        (p.x - next.x) ** 2 + (p.y - next.y) ** 2 + (p.z - next.z) ** 2;
      if (!(dNext < dCurrent)) break;
      fixIndex += 1;
    }
    const fix = fixes[fixIndex];
    times[i] = Number.isFinite(fix?.timeSec) ? fix.timeSec : null;
    speeds[i] = Number.isFinite(fix?.speedMps) ? fix.speedMps : null;
  }
  return { times, speeds };
}

/** Cubic ease-in-out; matches the 0.6–1 s camera transition. */
export function easeInOutCubic(t) {
  const u = Math.min(1, Math.max(0, Number(t) || 0));
  return u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
}

/**
 * Interpolate a camera offset while keeping it at a constant-ish radius and
 * rotating its direction on the great arc. A plain Cartesian lerp can pass
 * through the target and visibly clip the model; this keeps the camera on a
 * sphere around the grab point.
 *
 * @param {{x: number, y: number, z: number}} from
 * @param {{x: number, y: number, z: number}} to
 * @param {number} t
 * @returns {{x: number, y: number, z: number}}
 */
export function interpolateOffset(from, to, t) {
  const u = Math.min(1, Math.max(0, Number(t) || 0));
  const fx = Number(from?.x) || 0;
  const fy = Number(from?.y) || 0;
  const fz = Number(from?.z) || 0;
  const tx = Number(to?.x) || 0;
  const ty = Number(to?.y) || 0;
  const tz = Number(to?.z) || 0;
  const fromLength = Math.hypot(fx, fy, fz);
  const toLength = Math.hypot(tx, ty, tz);
  if (fromLength < 1e-6 || toLength < 1e-6) {
    // Degenerate offsets have no direction to rotate; fall back to a straight
    // lerp so the caller still gets a usable vector.
    return {
      x: lerpNumber(fx, tx, u),
      y: lerpNumber(fy, ty, u),
      z: lerpNumber(fz, tz, u),
    };
  }
  const ax = fx / fromLength;
  const ay = fy / fromLength;
  const az = fz / fromLength;
  const bx = tx / toLength;
  const by = ty / toLength;
  const bz = tz / toLength;
  const dot = Math.min(1, Math.max(-1, ax * bx + ay * by + az * bz));
  const angle = Math.acos(dot);
  let dx;
  let dy;
  let dz;
  if (angle < 1e-4) {
    dx = ax;
    dy = ay;
    dz = az;
  } else if (Math.abs(angle - Math.PI) < 1e-3) {
    // Antipodal directions need a stable perpendicular axis. ENU Z is the
    // natural choice for a camera orbit; fall back to X when the offset is
    // vertical.
    const px = Math.abs(az) < 0.9 ? 0 : 1;
    const py = 0;
    const pz = Math.abs(az) < 0.9 ? 1 : 0;
    const crossX = ay * pz - az * py;
    const crossY = az * px - ax * pz;
    const crossZ = ax * py - ay * px;
    const crossLength = Math.hypot(crossX, crossY, crossZ) || 1;
    dx = crossX / crossLength;
    dy = crossY / crossLength;
    dz = crossZ / crossLength;
  } else {
    const s = Math.sin(angle);
    const wa = Math.sin((1 - u) * angle) / s;
    const wb = Math.sin(u * angle) / s;
    dx = ax * wa + bx * wb;
    dy = ay * wa + by * wb;
    dz = az * wa + bz * wb;
    const dLength = Math.hypot(dx, dy, dz) || 1;
    dx /= dLength;
    dy /= dLength;
    dz /= dLength;
  }
  const length = fromLength + (toLength - fromLength) * u;
  return { x: dx * length, y: dy * length, z: dz * length };
}

/** Format a fix epoch (seconds) as UTC `HH:MM:SSZ`, or a dash when absent. */
export function formatFixTime(timeSec) {
  if (timeSec == null || timeSec === '') return '--:--:--Z';
  const value = Number(timeSec);
  if (!Number.isFinite(value)) return '--:--:--Z';
  const date = new Date(value * 1000);
  if (!Number.isFinite(date.getTime())) return '--:--:--Z';
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(
    date.getUTCMinutes(),
  ).padStart(2, '0')}:${String(date.getUTCSeconds()).padStart(2, '0')}Z`;
}

/** Keyboard-friendly altitude text: `3 210 m` / `FL 121` at cruise. */
export function formatAltitude(heightM) {
  if (heightM == null || heightM === '') return '--- m';
  const value = Number(heightM);
  if (!Number.isFinite(value)) return '--- m';
  const rounded = Math.round(value);
  return `${rounded.toLocaleString('en-US').replace(/,/g, ' ')} m`;
}

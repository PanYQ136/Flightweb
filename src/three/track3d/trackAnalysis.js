/**
 * 航迹回放 / 进近剖面 3D —— 纯函数层（不依赖 three / Cesium）。
 *
 * 数据契约：/api/flights/track/local 的 path=[[epochSec, lat, lon, altM, trk, flag], ...]。
 * 垂直放大仅作用于显示坐标 y = V·(alt − altMin)，读数始终使用真实高度。
 */

export const M_PER_DEG = 111320;
export const EARTH_RADIUS_M = 6371008.8;
export const FPM_PER_MPS = 196.850394;
export const VERTICAL_SCALES = Object.freeze([1, 3, 6]);
export const DEFAULT_VERTICAL_SCALE = 3;
export const SMOOTH_WINDOW = 5;
export const MAX_RENDER_POINTS = 600;

export const PHASE_COLORS = Object.freeze({
  climb: 0xf59e0b,
  level: 0x4fd1c5,
  descent: 0x60a5fa,
});

const DEG2RAD = Math.PI / 180;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

export function haversineM(lat1, lon1, lat2, lon2) {
  if (![lat1, lon1, lat2, lon2].every(finite)) return 0;
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG2RAD) *
      Math.cos(lat2 * DEG2RAD) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * 标准化 path：校验字段、按时间排序、重复时间保留后者、最多 600 点等距降采样
 * （保留首尾），空/非法返回 []。
 */
export function normalizeTrackPoints(path, maxPoints = MAX_RENDER_POINTS) {
  if (!Array.isArray(path)) return [];
  const raw = [];
  for (const row of path) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const t = Number(row[0]);
    const lat = Number(row[1]);
    const lon = Number(row[2]);
    const altM = Number(row[3]);
    const trk = Number(row[4]);
    if (![t, lat, lon, altM].every(Number.isFinite)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    raw.push({ t, lat, lon, altM, trk: Number.isFinite(trk) ? trk : 0 });
  }
  raw.sort((a, b) => a.t - b.t);
  const deduped = [];
  for (const p of raw) {
    if (deduped.length && deduped[deduped.length - 1].t === p.t) {
      deduped[deduped.length - 1] = p;
    } else {
      deduped.push(p);
    }
  }
  if (deduped.length <= maxPoints) return deduped;
  const limit = Math.max(2, Math.floor(maxPoints));
  const out = [];
  const lastIndex = deduped.length - 1;
  const used = new Set();
  for (let i = 0; i < limit; i += 1) {
    const idx = Math.round((i * lastIndex) / (limit - 1));
    if (used.has(idx)) continue;
    used.add(idx);
    out.push(deduped[idx]);
  }
  if (out[out.length - 1] !== deduped[lastIndex]) out.push(deduped[lastIndex]);
  return out;
}

/** 以轨迹中心为原点的局部 ENU 投影。 */
export function projectTrack(points) {
  if (!Array.isArray(points) || points.length === 0) {
    return { origin: null, points: [] };
  }
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
  }
  const origin = {
    lat: (minLat + maxLat) / 2,
    lon: (minLon + maxLon) / 2,
  };
  const cosLat = Math.cos(origin.lat * DEG2RAD);
  const projected = points.map((p) => ({
    ...p,
    x: (p.lon - origin.lon) * M_PER_DEG * cosLat,
    z: -(p.lat - origin.lat) * M_PER_DEG,
  }));
  return { origin, points: projected };
}

/** 高度 EMA（N=5，alpha=2/(N+1)）。 */
export function smoothSeries(values, windowN = SMOOTH_WINDOW) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const n = Math.max(1, Math.floor(windowN));
  const alpha = 2 / (n + 1);
  const out = [];
  let prev = Number.isFinite(values[0]) ? values[0] : 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = Number.isFinite(values[i]) ? values[i] : prev;
    prev = i === 0 ? v : alpha * v + (1 - alpha) * prev;
    out.push(prev);
  }
  return out;
}

export function phaseForVerticalSpeed(vsMps) {
  if (vsMps > 1) return 'climb';
  if (vsMps < -1) return 'descent';
  return 'level';
}

/**
 * 完整分析：投影 + 垂直显示缩放 + 平滑升降率 + 阶段 + 摘要。
 * @param {Array} path 原始 path 或归一化点
 * @param {{verticalScale?: number, smoothN?: number, maxPoints?: number}} [opts]
 */
export function analyzeTrack(path, opts = {}) {
  const verticalScale = VERTICAL_SCALES.includes(opts.verticalScale)
    ? opts.verticalScale
    : DEFAULT_VERTICAL_SCALE;
  const normalized = normalizeTrackPoints(path, opts.maxPoints);
  const projected = projectTrack(normalized);
  if (projected.points.length === 0) {
    return {
      points: [],
      origin: null,
      verticalScale,
      verticalOriginAltM: 0,
      totalDistanceM: 0,
      durationS: 0,
      minAltM: 0,
      maxAltM: 0,
      displayHeightM: 0,
      phases: { climb: 0, level: 0, descent: 0 },
      bounds: null,
      empty: true,
    };
  }
  const pts = projected.points;
  const minAltM = Math.min(...pts.map((p) => p.altM));
  const maxAltM = Math.max(...pts.map((p) => p.altM));
  const smoothed = smoothSeries(
    pts.map((p) => p.altM),
    opts.smoothN || SMOOTH_WINDOW,
  );
  const phases = { climb: 0, level: 0, descent: 0 };
  let totalDistanceM = 0;
  const out = [];
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (i > 0) {
      totalDistanceM += haversineM(
        pts[i - 1].lat,
        pts[i - 1].lon,
        p.lat,
        p.lon,
      );
    }
    let vsMps = 0;
    if (pts.length >= 2) {
      if (i === 0) {
        const dt = pts[1].t - pts[0].t;
        vsMps = dt > 0 ? (smoothed[1] - smoothed[0]) / dt : 0;
      } else if (i === pts.length - 1) {
        const dt = pts[i].t - pts[i - 1].t;
        vsMps = dt > 0 ? (smoothed[i] - smoothed[i - 1]) / dt : 0;
      } else {
        const dt = pts[i + 1].t - pts[i - 1].t;
        vsMps = dt > 0 ? (smoothed[i + 1] - smoothed[i - 1]) / dt : 0;
      }
    }
    const phase = phaseForVerticalSpeed(vsMps);
    phases[phase] += 1;
    out.push({
      t: p.t,
      lat: p.lat,
      lon: p.lon,
      altM: p.altM,
      trk: p.trk,
      x: p.x,
      z: p.z,
      y: verticalScale * (p.altM - minAltM),
      displayAltM: verticalScale * (p.altM - minAltM),
      vsMps,
      vsFpm: vsMps * FPM_PER_MPS,
      phase,
    });
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of out) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  const bounds = {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    width: maxX - minX,
    height: maxY - minY,
    length: maxZ - minZ,
  };
  return {
    points: out,
    origin: projected.origin,
    verticalScale,
    verticalOriginAltM: minAltM,
    totalDistanceM,
    durationS: out[out.length - 1].t - out[0].t,
    minAltM,
    maxAltM,
    displayHeightM: bounds.height,
    phases,
    bounds,
    empty: false,
  };
}

/** 在分析结果上按时间 t 插值游标（二分查找，端点夹取）。 */
export function sampleTrackAt(analysis, t) {
  const pts = analysis?.points || [];
  if (pts.length === 0) return null;
  if (!finite(t)) return { ...pts[0], index: 0, alpha: 0 };
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (t <= first.t) return { ...first, index: 0, alpha: 0 };
  if (t >= last.t) {
    return { ...last, index: pts.length - 1, alpha: 0 };
  }
  let lo = 0;
  let hi = pts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[hi];
  const span = b.t - a.t;
  const alpha = span > 0 ? (t - a.t) / span : 0;
  const lerp = (p, q) => p + (q - p) * alpha;
  return {
    t,
    lat: lerp(a.lat, b.lat),
    lon: lerp(a.lon, b.lon),
    altM: lerp(a.altM, b.altM),
    trk: lerp(a.trk, b.trk),
    x: lerp(a.x, b.x),
    z: lerp(a.z, b.z),
    y: lerp(a.y, b.y),
    vsMps: lerp(a.vsMps, b.vsMps),
    vsFpm: lerp(a.vsMps, b.vsMps) * FPM_PER_MPS,
    phase: alpha < 0.5 ? a.phase : b.phase,
    index: lo,
    alpha,
  };
}

/** 竖直剖面高度包络比（供单测与验收核对垂直放大）。 */
export function displayHeightRatio(path, vA, vB) {
  const a = analyzeTrack(path, { verticalScale: vA });
  const b = analyzeTrack(path, { verticalScale: vB });
  if (a.empty || b.empty || a.displayHeightM <= 0) return 0;
  return b.displayHeightM / a.displayHeightM;
}

/** 确定性 DEMO 进近轨迹（向北京首都机场方向下降，36 点 × 20 s，共 700 s）。 */
export function makeDemoTrack() {
  const startT = 1700000000;
  const startLat = 40.56;
  const startLon = 116.44;
  const originLat = 40.2;
  const cosLat = Math.cos(originLat * DEG2RAD);
  const n = 36;
  const path = [];
  let east = 0;
  let north = 0;
  for (let i = 0; i < n; i += 1) {
    const frac = i / (n - 1);
    const headingDeg = 170 + 12 * frac;
    const speedKt = 220 - 80 * Math.min(1, frac * 1.15);
    const distM = speedKt * 0.514444 * 20;
    if (i > 0) {
      const rad = headingDeg * DEG2RAD;
      east += Math.sin(rad) * distM;
      north += Math.cos(rad) * distM;
    }
    let altM;
    if (i <= 23) {
      const f = i / 23;
      altM = 9000 - 8700 * f ** 1.12;
    } else {
      altM = 300;
    }
    const lon = startLon + east / (M_PER_DEG * cosLat);
    const lat = startLat + north / M_PER_DEG;
    path.push([
      startT + i * 20,
      Math.round(lat * 1e5) / 1e5,
      Math.round(lon * 1e5) / 1e5,
      Math.round(altM),
      Math.round(headingDeg),
      0,
    ]);
  }
  return path;
}

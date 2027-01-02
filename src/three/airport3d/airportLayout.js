/**
 * 机场局部 3D —— 纯函数层（不依赖 three / Cesium）。
 *
 * 输入契约对齐 /api/airport/ground?icao=：runways[] / pavements[] / bounds / counts /
 * truncated。坐标约定：three 局部 ENU，X 东、Y 上、Z 南（北为 −Z）；原点取机场
 * 地面数据包围盒中心；1° 纬度 = 111320 m（与服务端切平面口径一致）。
 */

export const M_PER_DEG = 111320;
export const EARTH_RADIUS_M = 6371008.8;
export const KT_TO_MS = 0.514444;
export const RUNWAY_Y = 0.8;
export const PAVEMENT_Y = 0.35;
export const LABEL_Y = 2;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const round = (value, digits = 6) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

export function normalizeDeg(value) {
  if (!finite(value)) return 0;
  return ((value % 360) + 360) % 360;
}

export function angularDeltaDeg(fromDeg, toDeg) {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

/** Haversine 距离（米）。 */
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

/** 起点到终点的初始方位角（度，0=北，顺时针）。 */
export function bearingDeg(lat1, lon1, lat2, lon2) {
  if (![lat1, lon1, lat2, lon2].every(finite)) return 0;
  const p1 = lat1 * DEG2RAD;
  const p2 = lat2 * DEG2RAD;
  const dl = (lon2 - lon1) * DEG2RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x =
    Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return normalizeDeg(Math.atan2(y, x) * RAD2DEG);
}

/** 经纬度 → 以 origin 为原点的局部 ENU（X 东 / Z 南，米）。 */
export function projectLocal(lon, lat, originLon, originLat) {
  if (![lon, lat, originLon, originLat].every(finite)) return null;
  const x = (lon - originLon) * M_PER_DEG * Math.cos(originLat * DEG2RAD);
  const dz = (lat - originLat) * M_PER_DEG;
  return [x === 0 ? 0 : x, dz === 0 ? 0 : -dz];
}

/** 局部 ENU 偏移（东/北，米）→ 经纬度。 */
export function offsetLonLat(lon, lat, eastM, northM) {
  const dLat = northM / M_PER_DEG;
  const dLon = eastM / (M_PER_DEG * Math.cos(lat * DEG2RAD));
  return [round(lon + dLon), round(lat + dLat)];
}

/** 以中心点、朝向、长度、宽度生成跑道四边形（[lon, lat] 顺序）。 */
export function runwayPolygon(
  lon,
  lat,
  headingDeg,
  lengthM,
  widthM,
  steps = 1,
) {
  const heading = normalizeDeg(headingDeg) * DEG2RAD;
  const alongE = Math.sin(heading);
  const alongN = Math.cos(heading);
  const perpE = Math.cos(heading);
  const perpN = -Math.sin(heading);
  const halfL = Math.max(0, lengthM) / 2;
  const halfW = Math.max(0, widthM) / 2;
  const n = Math.max(1, Math.floor(steps));
  const corners = [];
  // 沿长度分段，便于服务端/渲染共同保持一致的四边形边界。
  for (let i = 0; i <= n; i += 1) {
    const l = -halfL + (lengthM * i) / n;
    const e = alongE * l + perpE * -halfW;
    const nn = alongN * l + perpN * -halfW;
    corners.push(offsetLonLat(lon, lat, e, nn));
  }
  for (let i = n; i >= 0; i -= 1) {
    const l = -halfL + (lengthM * i) / n;
    const e = alongE * l + perpE * halfW;
    const nn = alongN * l + perpN * halfW;
    corners.push(offsetLonLat(lon, lat, e, nn));
  }
  return corners;
}

function validRing(points) {
  if (!Array.isArray(points)) return [];
  const out = [];
  for (const p of points) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const lon = Number(p[0]);
    const lat = Number(p[1]);
    if (!finite(lon) || !finite(lat)) continue;
    out.push([lon, lat]);
  }
  return out.length >= 3 ? out : [];
}

/** 归一化 /api/airport/ground 返回，剔除坏点与空跑道（不修改原对象）。 */
export function normalizeGround(payload) {
  const rawRunways = Array.isArray(payload?.runways) ? payload.runways : [];
  const rawPavements = Array.isArray(payload?.pavements)
    ? payload.pavements
    : [];
  const runways = [];
  for (const r of rawRunways) {
    if (!r || typeof r !== 'object') continue;
    const polygon = validRing(r.polygon);
    if (polygon.length < 3) continue;
    const ends = Array.isArray(r.ends)
      ? r.ends
          .filter(
            (end) =>
              end &&
              finite(Number(end.lat)) &&
              finite(Number(end.lon)) &&
              typeof end.ident === 'string',
          )
          .map((end) => ({
            ident: end.ident,
            lat: Number(end.lat),
            lon: Number(end.lon),
            elevationFt: finite(Number(end.elevationFt))
              ? Number(end.elevationFt)
              : null,
          }))
      : [];
    const widthM = finite(Number(r.widthM)) ? Number(r.widthM) : 45;
    const lengthM = finite(Number(r.lengthM)) ? Number(r.lengthM) : 0;
    const headingDeg = finite(Number(r.headingDeg))
      ? normalizeDeg(Number(r.headingDeg))
      : ends.length >= 2
        ? bearingDeg(ends[0].lat, ends[0].lon, ends[1].lat, ends[1].lon)
        : 0;
    runways.push({
      ident: String(r.ident || (ends[0] && ends[0].ident) || 'RWY'),
      idents: Array.isArray(r.idents) ? r.idents.map(String) : [],
      widthM,
      lengthM,
      headingDeg,
      surface: typeof r.surface === 'string' ? r.surface : null,
      polygon,
      ends,
    });
  }
  const pavements = [];
  for (const p of rawPavements) {
    if (!p || typeof p !== 'object') continue;
    const outer = validRing(p.points);
    if (outer.length < 3) continue;
    const holes = Array.isArray(p.holes)
      ? p.holes.map(validRing).filter((ring) => ring.length >= 3)
      : [];
    pavements.push({ points: p.points, outer, holes });
  }
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const visit = (ring) => {
    for (const [lon, lat] of ring) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
  };
  for (const r of runways) visit(r.polygon);
  for (const p of pavements) {
    visit(p.outer);
    for (const h of p.holes) visit(h);
  }
  const hasBounds = Number.isFinite(minLon);
  return {
    icao: typeof payload?.icao === 'string' ? payload.icao.toUpperCase() : null,
    runways,
    pavements,
    bounds: hasBounds
      ? {
          minLon: round(minLon),
          maxLon: round(maxLon),
          minLat: round(minLat),
          maxLat: round(maxLat),
          centerLon: round((minLon + maxLon) / 2),
          centerLat: round((minLat + maxLat) / 2),
        }
      : null,
    counts: {
      runways: runways.length,
      pavements: pavements.length,
      sourceRunways: rawRunways.length,
      sourcePavements: rawPavements.length,
    },
    truncated: payload?.truncated === true,
  };
}

/** 把归一化地面数据投影为以包围盒中心为原点的局部场景数据。 */
export function buildAirportSceneData(payload) {
  const ground = normalizeGround(payload);
  if (!ground.bounds) {
    return {
      ground,
      origin: null,
      runways: [],
      pavements: [],
      bbox: null,
      radiusM: 0,
      empty: true,
    };
  }
  const originLon = ground.bounds.centerLon;
  const originLat = ground.bounds.centerLat;
  const runways = ground.runways.map((r) => {
    const corners = r.polygon
      .map(([lon, lat]) => projectLocal(lon, lat, originLon, originLat))
      .filter(Boolean);
    let cx = 0;
    let cz = 0;
    for (const [x, z] of corners) {
      cx += x;
      cz += z;
    }
    cx /= Math.max(1, corners.length);
    cz /= Math.max(1, corners.length);
    let lengthComputedM = 0;
    if (r.ends.length >= 2) {
      lengthComputedM = haversineM(
        r.ends[0].lat,
        r.ends[0].lon,
        r.ends[1].lat,
        r.ends[1].lon,
      );
    } else if (corners.length >= 2) {
      for (let i = 0; i < corners.length; i += 1) {
        const a = corners[i];
        const b = corners[(i + 1) % corners.length];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (d > lengthComputedM) lengthComputedM = d;
      }
    }
    return {
      ident: r.ident,
      idents: r.idents,
      widthM: r.widthM,
      lengthM: r.lengthM || lengthComputedM,
      lengthComputedM,
      headingDeg: r.headingDeg,
      surface: r.surface,
      corners,
      center: [cx, cz],
      ends: r.ends,
    };
  });
  const pavements = ground.pavements.map((p) => ({
    outer: p.outer
      .map(([lon, lat]) => projectLocal(lon, lat, originLon, originLat))
      .filter(Boolean),
    holes: p.holes.map((ring) =>
      ring
        .map(([lon, lat]) => projectLocal(lon, lat, originLon, originLat))
        .filter(Boolean),
    ),
  }));
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const visit = (pts) => {
    for (const [x, z] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  };
  for (const r of runways) visit(r.corners);
  for (const p of pavements) {
    visit(p.outer);
    for (const hole of p.holes) visit(hole);
  }
  const hasBox = Number.isFinite(minX);
  const bbox = hasBox
    ? {
        minX,
        maxX,
        minZ,
        maxZ,
        width: maxX - minX,
        depth: maxZ - minZ,
        centerX: (minX + maxX) / 2,
        centerZ: (minZ + maxZ) / 2,
      }
    : null;
  const radiusM = bbox
    ? Math.max(500, Math.hypot(bbox.width, bbox.depth) / 2)
    : 0;
  return {
    ground,
    origin: { lon: originLon, lat: originLat },
    runways,
    pavements,
    bbox,
    radiusM,
    empty: runways.length === 0 && pavements.length === 0,
  };
}

/**
 * 风箭头（航线去向 = 气象来向 + 180°）。
 * @param {number} fromDeg 气象风向（度，来向）
 * @param {number} speedKt 风速（节）
 * @param {{maxLengthM?: number}} [opts]
 */
export function windArrowFromMetar(fromDeg, speedKt, opts = {}) {
  const from = normalizeDeg(Number(fromDeg));
  const speed = finite(Number(speedKt)) ? Math.max(0, Number(speedKt)) : 0;
  const maxLengthM = finite(opts.maxLengthM)
    ? Math.max(100, opts.maxLengthM)
    : 2500;
  const speedMs = speed * KT_TO_MS;
  const lengthM = Math.min(
    0.25 * maxLengthM,
    Math.max(
      0.06 * maxLengthM,
      Math.min(0.25 * maxLengthM, 0.1 * maxLengthM * (speedMs / 10)),
    ),
  );
  const toDeg = normalizeDeg(from + 180);
  const rad = toDeg * DEG2RAD;
  return {
    fromDeg: from,
    toDeg,
    speedKt: speed,
    speedMs,
    lengthM,
    dirX: Math.sin(rad),
    dirZ: -Math.cos(rad),
  };
}

function rectPatch(lon, lat, widthM, heightM) {
  const hw = widthM / 2;
  const hh = heightM / 2;
  return [
    offsetLonLat(lon, lat, -hw, -hh),
    offsetLonLat(lon, lat, hw, -hh),
    offsetLonLat(lon, lat, hw, hh),
    offsetLonLat(lon, lat, -hw, hh),
  ];
}

function demoRunway(
  lon,
  lat,
  identA,
  identB,
  headingDeg,
  lengthM,
  widthM,
  eastM,
  northM,
) {
  const [clon, clat] = offsetLonLat(lon, lat, eastM, northM);
  const heading = normalizeDeg(headingDeg) * DEG2RAD;
  const half = lengthM / 2;
  const endA = offsetLonLat(
    clon,
    clat,
    Math.sin(heading) * -half,
    Math.cos(heading) * -half,
  );
  const endB = offsetLonLat(
    clon,
    clat,
    Math.sin(heading) * half,
    Math.cos(heading) * half,
  );
  return {
    ident: identA,
    idents: [identA, identB],
    widthM,
    lengthM,
    headingDeg: normalizeDeg(headingDeg),
    surface: 'asphalt',
    polygon: runwayPolygon(clon, clat, headingDeg, lengthM, widthM),
    ends: [
      { ident: identA, lat: endA[1], lon: endA[0], elevationFt: 116 },
      { ident: identB, lat: endB[1], lon: endB[0], elevationFt: 116 },
    ],
  };
}

/** 内置演示机场地面数据（当接口不可用时由面板显式标 DEMO 使用）。 */
export function makeDemoGround(icao = 'ZBAA') {
  if (String(icao).toUpperCase() === 'ZSSS') {
    const lon = 121.3363;
    const lat = 31.1979;
    return {
      icao: 'ZSSS',
      demo: true,
      runways: [
        demoRunway(lon, lat, '18L', '36R', 180, 3400, 45, -650, -50),
        demoRunway(lon, lat, '18R', '36L', 180, 3300, 60, 650, 50),
      ],
      pavements: [
        { points: rectPatch(lon, lat, 700, 420), holes: [] },
        { points: rectPatch(lon, lat, 460, 380), holes: [] },
      ],
      truncated: false,
    };
  }
  const lon = 116.5846;
  const lat = 40.0801;
  return {
    icao: 'ZBAA',
    demo: true,
    runways: [
      demoRunway(lon, lat, '36L', '18R', 356, 3800, 60, 0, 0),
      demoRunway(lon, lat, '36R', '18L', 356, 3200, 50, 1900, 180),
      demoRunway(lon, lat, '01', '19', 10, 3800, 60, -420, 260),
    ],
    pavements: [
      { points: rectPatch(lon, lat, 900, 520), holes: [] },
      { points: rectPatch(lon, lat, 640, 420), holes: [] },
      { points: rectPatch(lon, lat, 520, 320), holes: [] },
    ],
    truncated: false,
  };
}

/** 从归一化数据中取第一条跑道端点计算的朝向（供测试/统计校验）。 */
export function runwayHeadingFromEnds(runway) {
  if (!runway || !Array.isArray(runway.ends) || runway.ends.length < 2)
    return null;
  return bearingDeg(
    runway.ends[0].lat,
    runway.ends[0].lon,
    runway.ends[1].lat,
    runway.ends[1].lon,
  );
}

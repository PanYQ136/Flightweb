/**
 * 姿态验收用的“机动航路”：螺旋、俯冲、急转、八字等。
 *
 * 和 `ATTITUDE_ROUTES` 里的小圆盘旋不同，这些航路要在三维上改变高度与航向，
 * 所以用密集 waypoint 描述（`kind:'maneuver'`），由 `scenarioSample` 采样。
 * 目的仍然是让离线探针能稳定产生俯仰/滚转的组合，覆盖实机测试很难等到的姿态。
 *
 * 航路是合成的演示几何，不代表任何真实飞行程序或运行建议。
 */

const RAD = Math.PI / 180;
const EARTH_RADIUS_KM = 6371.0088;

/** 球面 destination：方位角自北顺时针。 */
function destination(center, distanceKm, bearingRad) {
  const angular = distanceKm / EARTH_RADIUS_KM;
  const lat0 = center.latitude * RAD;
  const lon0 = center.longitude * RAD;
  const sinLat = Math.sin(lat0);
  const cosLat = Math.cos(lat0);
  const sinAng = Math.sin(angular);
  const cosAng = Math.cos(angular);
  const cosB = Math.cos(bearingRad);
  const sinB = Math.sin(bearingRad);
  const sinLat2 = sinLat * cosAng + cosLat * sinAng * cosB;
  return {
    latitude: Math.asin(sinLat2) / RAD,
    longitude:
      (lon0 + Math.atan2(sinB * sinAng * cosLat, cosAng - sinLat * sinLat2)) /
      RAD,
  };
}

/** 局部东/北偏移（km）→ 经纬度。 */
function localToLatLon(center, eastKm, northKm) {
  const distance = Math.hypot(eastKm, northKm);
  if (distance < 1e-9) {
    return { latitude: center.latitude, longitude: center.longitude };
  }
  return destination(center, distance, Math.atan2(eastKm, northKm));
}

function greatCircleKm(a, b) {
  const toVec = (p) => {
    const lat = p.latitude * RAD;
    const lon = p.longitude * RAD;
    return [
      Math.cos(lat) * Math.cos(lon),
      Math.cos(lat) * Math.sin(lon),
      Math.sin(lat),
    ];
  };
  const va = toVec(a);
  const vb = toVec(b);
  const dot = Math.min(
    1,
    Math.max(-1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]),
  );
  return Math.acos(dot) * EARTH_RADIUS_KM;
}

/** 采样几何 → waypoint 航路。`pointAt(t)` 返回局部坐标与高度。 */
function buildManeuverRoute({
  id,
  label,
  flight,
  site,
  speedKts,
  pointAt,
  samples = 96,
}) {
  const points = [];
  for (let i = 0; i < samples; i++) {
    const t = i / (samples - 1);
    const local = pointAt(t);
    const { latitude, longitude } = localToLatLon(
      site,
      local.eastKm,
      local.northKm,
    );
    points.push({
      latitude,
      longitude,
      altFt: Math.round(local.altFt),
      speedKts,
      phase: label,
      event: null,
    });
  }
  let lengthKm = 0;
  for (let i = 1; i < points.length; i++) {
    lengthKm += greatCircleKm(points[i - 1], points[i]);
  }
  const durationSec = (lengthKm / (speedKts * 1.852)) * 3600;
  const first = points[0];
  const last = points[points.length - 1];
  return {
    id,
    label,
    kind: 'maneuver',
    maneuver: true,
    flight,
    typeCode: 'B738',
    speedKts,
    durationSec,
    waypoints: points,
    from: { iata: 'MNV', latitude: first.latitude, longitude: first.longitude },
    to: { iata: 'MNV', latitude: last.latitude, longitude: last.longitude },
  };
}

const TAU = Math.PI * 2;

/** 盘旋：`turns` 圈，可用 `direction` 反向。 */
function helix(radiusKm, turns, altFrom, altTo, direction = 1) {
  return (t) => {
    const angle = direction * TAU * turns * t;
    return {
      eastKm: Math.sin(angle) * radiusKm,
      northKm: Math.cos(angle) * radiusKm,
      altFt: altFrom + (altTo - altFrom) * t,
    };
  };
}

/** 圆弧：`startDeg`/`sweepDeg` 以正北为 0、顺时针为正。 */
function arc(radiusKm, startDeg, sweepDeg, altFrom, altTo) {
  return (t) => {
    const angle = (startDeg + sweepDeg * t) * RAD;
    return {
      eastKm: Math.sin(angle) * radiusKm,
      northKm: Math.cos(angle) * radiusKm,
      altFt: altFrom + (altTo - altFrom) * t,
    };
  };
}

/** 直线：东向 `fromKm`→`toKm`，可带固定北向偏移。 */
function straight(fromKm, toKm, altFrom, altTo, northKm = 0) {
  return (t) => ({
    eastKm: fromKm + (toKm - fromKm) * t,
    northKm,
    altFt: altFrom + (altTo - altFrom) * t,
  });
}

const SITES = Object.freeze([
  { latitude: 30.4, longitude: 119.35 },
  { latitude: 30.4, longitude: 119.9 },
  { latitude: 30.4, longitude: 120.45 },
  { latitude: 30.4, longitude: 121.0 },
  { latitude: 29.95, longitude: 119.35 },
  { latitude: 29.95, longitude: 119.9 },
  { latitude: 29.95, longitude: 120.45 },
  { latitude: 29.95, longitude: 121.0 },
  { latitude: 29.5, longitude: 119.35 },
  { latitude: 29.5, longitude: 119.9 },
  { latitude: 29.5, longitude: 120.45 },
  { latitude: 29.5, longitude: 121.0 },
]);

/** 12 条机动姿态航路，呼号 ATT5–ATT16，每条固定一架探针。 */
export const ATTITUDE_MANEUVERS = Object.freeze(
  [
    {
      id: 'ATT-R-SPIRAL-UP',
      label: '右螺旋上升',
      flight: 'ATT5',
      speedKts: 240,
      pointAt: helix(5, 1.5, 8000, 24000),
    },
    {
      id: 'ATT-L-SPIRAL-DOWN',
      label: '左螺旋下降',
      flight: 'ATT6',
      speedKts: 240,
      pointAt: helix(5, 1.5, 24000, 8000, -1),
    },
    {
      id: 'ATT-U-DIVE',
      label: 'U 型俯冲',
      flight: 'ATT7',
      speedKts: 250,
      pointAt: (t) => ({
        eastKm: -10 + 20 * t,
        northKm: 0,
        altFt: 16000 - 6000 * Math.sin(Math.PI * t),
      }),
    },
    {
      id: 'ATT-STEEP-CLIMB',
      label: '大仰角爬升',
      flight: 'ATT8',
      speedKts: 250,
      pointAt: straight(-6, 6, 12000, 18000),
    },
    {
      id: 'ATT-STEEP-DESC',
      label: '大俯角下降',
      flight: 'ATT9',
      speedKts: 250,
      pointAt: straight(-6, 6, 18000, 12000),
    },
    {
      id: 'ATT-CHANDELLE',
      label: '急转爬升',
      flight: 'ATT10',
      speedKts: 230,
      pointAt: arc(4, 180, 180, 14000, 17000),
    },
    {
      id: 'ATT-LAZY-EIGHT',
      label: '懒八字',
      flight: 'ATT11',
      speedKts: 230,
      pointAt: (t) => {
        const angle = TAU * t;
        return {
          eastKm: 3.5 * Math.cos(angle),
          northKm: 3.5 * Math.sin(angle) * Math.cos(angle),
          altFt: 16000 + 900 * Math.sin(2 * angle),
        };
      },
    },
    {
      id: 'ATT-S-TURN',
      label: 'S 形转弯',
      flight: 'ATT12',
      speedKts: 250,
      pointAt: (t) => ({
        eastKm: -8 + 16 * t,
        northKm: 2.2 * Math.sin(TAU * t),
        altFt: 16000,
      }),
    },
    {
      id: 'ATT-WINGOVER',
      label: '大坡度掉头',
      flight: 'ATT13',
      speedKts: 230,
      pointAt: arc(2.2, 180, 180, 16000, 16000),
    },
    {
      id: 'ATT-IMMELMANN',
      label: '半筋斗翻转',
      flight: 'ATT14',
      speedKts: 230,
      pointAt: arc(3, 180, 180, 14000, 18000),
    },
    {
      id: 'ATT-SPLIT-S',
      label: '半滚倒转俯冲',
      flight: 'ATT15',
      speedKts: 250,
      pointAt: arc(3, 0, 180, 18000, 14000),
    },
    {
      id: 'ATT-PORPOISE',
      label: '波浪起伏',
      flight: 'ATT16',
      speedKts: 250,
      pointAt: (t) => ({
        eastKm: -9 + 18 * t,
        northKm: 0,
        altFt: 16000 + 1500 * Math.sin(3 * TAU * t),
      }),
    },
  ].map((spec, index) =>
    buildManeuverRoute({
      ...spec,
      site: SITES[index % SITES.length],
    }),
  ),
);

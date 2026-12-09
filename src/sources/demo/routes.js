import { ATTITUDE_MANEUVERS } from './attitudeManeuvers.js';
import { EXTREME_ROUTES } from './extremeScenarios.js';

/**
 * 演示机队的 12 条航路（指导文件 §3.6 演示契约）。
 *
 * 为什么是航路而不是绕枢纽打圈：绕圈机队的航迹角始终在转，看不出"某条航线
 * 正在飞"，也无法解释速度/巡航高度为什么是那个值。按真实机场对之间的大圆
 * 航线飞，航迹角自然分段变化，跨洋段的纬度弯曲也真实（PEK–LAX 会走北纬
 * 50° 附近，而不是赤道直线）。
 *
 * 端点坐标取机场参考点（WGS-84 十进制度），够演示用；这里不做跑道级精度。
 */

/**
 * 姿态验收用的盘旋航路：不是机场对航线，而是在固定圆心上的小圆。
 *
 * 目的：让 `turnRateDps` 稳定超过 0.4°/s 死区，从而产生真实滚转；同时用
 * `direction=1/-1` 区分右转/左转，用 `rateFpm=±3000` 区分爬升/下降。
 * 4 条航路各配一架固定呼号的探针机，方便运行态直接选中。
 */
export const ATTITUDE_ROUTES = Object.freeze([
  {
    id: 'ATT-R-CLIMB',
    label: '右转爬升',
    kind: 'orbit',
    center: { latitude: 31.05, longitude: 121.45 },
    from: { iata: 'ORB', latitude: 31.05, longitude: 121.45 },
    to: { iata: 'ORB', latitude: 31.05, longitude: 121.45 },
    radiusKm: 8,
    direction: 1,
    progress0: 0,
    speedKts: 240,
    cruiseFt: 16000,
    rateFpm: 3000,
    flight: 'ATT1',
    typeCode: 'B738',
  },
  {
    id: 'ATT-L-DESC',
    label: '左转下降',
    kind: 'orbit',
    center: { latitude: 30.65, longitude: 121.35 },
    from: { iata: 'ORB', latitude: 30.65, longitude: 121.35 },
    to: { iata: 'ORB', latitude: 30.65, longitude: 121.35 },
    radiusKm: 8,
    direction: -1,
    progress0: 0.25,
    speedKts: 240,
    cruiseFt: 16000,
    rateFpm: -3000,
    flight: 'ATT2',
    typeCode: 'B738',
  },
  {
    id: 'ATT-R-LEVEL',
    label: '右转平飞',
    kind: 'orbit',
    center: { latitude: 31.05, longitude: 121.85 },
    from: { iata: 'ORB', latitude: 31.05, longitude: 121.85 },
    to: { iata: 'ORB', latitude: 31.05, longitude: 121.85 },
    radiusKm: 8,
    direction: 1,
    progress0: 0.5,
    speedKts: 240,
    cruiseFt: 16000,
    rateFpm: 0,
    flight: 'ATT3',
    typeCode: 'B738',
  },
  {
    id: 'ATT-L-LEVEL',
    label: '左转平飞',
    kind: 'orbit',
    center: { latitude: 30.65, longitude: 121.85 },
    from: { iata: 'ORB', latitude: 30.65, longitude: 121.85 },
    to: { iata: 'ORB', latitude: 30.65, longitude: 121.85 },
    radiusKm: 8,
    direction: -1,
    progress0: 0.75,
    speedKts: 240,
    cruiseFt: 16000,
    rateFpm: 0,
    flight: 'ATT4',
    typeCode: 'B738',
  },
]);

/** 12 条航路，覆盖国内、跨太平洋、跨大西洋、欧洲—中东、东南亚—大洋洲等方向。 */
export const DEMO_ROUTES = Object.freeze([
  {
    id: 'PEK-PVG',
    from: { iata: 'PEK', latitude: 40.0799, longitude: 116.6031 },
    to: { iata: 'PVG', latitude: 31.1443, longitude: 121.8083 },
  },
  {
    id: 'PVG-LAX',
    from: { iata: 'PVG', latitude: 31.1443, longitude: 121.8083 },
    to: { iata: 'LAX', latitude: 33.9416, longitude: -118.4085 },
  },
  {
    id: 'JFK-LHR',
    from: { iata: 'JFK', latitude: 40.6413, longitude: -73.7781 },
    to: { iata: 'LHR', latitude: 51.47, longitude: -0.4543 },
  },
  {
    id: 'FRA-DXB',
    from: { iata: 'FRA', latitude: 50.0379, longitude: 8.5622 },
    to: { iata: 'DXB', latitude: 25.2532, longitude: 55.3657 },
  },
  {
    id: 'SYD-SIN',
    from: { iata: 'SYD', latitude: -33.9399, longitude: 151.1753 },
    to: { iata: 'SIN', latitude: 1.3644, longitude: 103.9915 },
  },
  {
    id: 'HND-SFO',
    from: { iata: 'HND', latitude: 35.5494, longitude: 139.7798 },
    to: { iata: 'SFO', latitude: 37.6213, longitude: -122.379 },
  },
  {
    id: 'CDG-JFK',
    from: { iata: 'CDG', latitude: 49.0097, longitude: 2.5479 },
    to: { iata: 'JFK', latitude: 40.6413, longitude: -73.7781 },
  },
  {
    id: 'DEL-BOM',
    from: { iata: 'DEL', latitude: 28.5562, longitude: 77.1 },
    to: { iata: 'BOM', latitude: 19.0896, longitude: 72.8656 },
  },
  {
    id: 'GRU-MAD',
    from: { iata: 'GRU', latitude: -23.4356, longitude: -46.4731 },
    to: { iata: 'MAD', latitude: 40.4936, longitude: -3.5668 },
  },
  {
    id: 'JNB-CPT',
    from: { iata: 'JNB', latitude: -26.1392, longitude: 28.246 },
    to: { iata: 'CPT', latitude: -33.9715, longitude: 18.6021 },
  },
  {
    id: 'MOW-PEK',
    from: { iata: 'SVO', latitude: 55.9726, longitude: 37.4146 },
    to: { iata: 'PEK', latitude: 40.0799, longitude: 116.6031 },
  },
  {
    id: 'SEA-NRT',
    from: { iata: 'SEA', latitude: 47.4502, longitude: -122.3088 },
    to: { iata: 'NRT', latitude: 35.7647, longitude: 140.3864 },
  },
  ...ATTITUDE_ROUTES,
  ...ATTITUDE_MANEUVERS,
  ...EXTREME_ROUTES,
]);

/** 地球平均半径（km），用于大圆距离。 */
const EARTH_RADIUS_KM = 6371.0088;
const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/** 经纬度 → 单位球面向量。 */
function toVector(latitude, longitude) {
  const lat = latitude * RAD;
  const lon = longitude * RAD;
  const cosLat = Math.cos(lat);
  return [cosLat * Math.cos(lon), cosLat * Math.sin(lon), Math.sin(lat)];
}

/** 单位球面向量 → 经纬度。 */
function toLatLon([x, y, z]) {
  return {
    latitude: Math.atan2(z, Math.hypot(x, y)) * DEG,
    longitude: Math.atan2(y, x) * DEG,
  };
}

/**
 * 大圆插值（球面线性插值）。`t=0` 落在起点，`t=1` 落在终点。
 * 走球面而不是经纬度线性插值：跨太平洋航段用线性插值会贴着赤道飞，
 * 与真实航路（中高纬度大圆）相差上千公里。
 */
export function greatCirclePoint(from, to, t) {
  const a = toVector(from.latitude, from.longitude);
  const b = toVector(to.latitude, to.longitude);
  const dot = Math.min(
    1,
    Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]),
  );
  const omega = Math.acos(dot);
  if (omega < 1e-9)
    return { latitude: from.latitude, longitude: from.longitude };
  const sinOmega = Math.sin(omega);
  const wa = Math.sin((1 - t) * omega) / sinOmega;
  const wb = Math.sin(t * omega) / sinOmega;
  return toLatLon([
    a[0] * wa + b[0] * wb,
    a[1] * wa + b[1] * wb,
    a[2] * wa + b[2] * wb,
  ]);
}

/** 两点间大圆距离（km）。 */
export function greatCircleDistanceKm(from, to) {
  const a = toVector(from.latitude, from.longitude);
  const b = toVector(to.latitude, to.longitude);
  const dot = Math.min(
    1,
    Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]),
  );
  return Math.acos(dot) * EARTH_RADIUS_KM;
}

/** 航迹角（自北顺时针，0–360）：取航路当前点的前向切线，跨 0°/180° 不会跳变。 */
export function greatCircleTrack(from, to, t) {
  const eps = 1e-4;
  const forward = t < 1 - eps;
  const a = greatCirclePoint(from, to, forward ? t : t - eps);
  const b = greatCirclePoint(from, to, forward ? t + eps : t);
  const lat1 = a.latitude * RAD;
  const lat2 = b.latitude * RAD;
  const dLon = (b.longitude - a.longitude) * RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const bearing = Math.atan2(y, x) * DEG;
  return forward ? (bearing + 360) % 360 : (bearing + 180) % 360;
}

/**
 * 圆圆上的点：`angleRad=0` 在圆心正北，顺时针增加。
 * 用球面 destination 公式而不是平面近似，8 km 半径下两者差别可忽略，
 * 但公式统一后无极性/经度跳变。
 */
export function orbitPoint(center, radiusKm, angleRad) {
  const angular = radiusKm / EARTH_RADIUS_KM;
  const lat0 = center.latitude * RAD;
  const lon0 = center.longitude * RAD;
  const cosLat = Math.cos(lat0);
  const sinLat = Math.sin(lat0);
  const cosAng = Math.cos(angular);
  const sinAng = Math.sin(angular);
  const cosTheta = Math.cos(angleRad);
  const sinTheta = Math.sin(angleRad);
  const sinLatPoint = sinLat * cosAng + cosLat * sinAng * cosTheta;
  return {
    latitude: Math.asin(sinLatPoint) * DEG,
    longitude:
      (lon0 +
        Math.atan2(sinTheta * sinAng * cosLat, cosAng - sinLat * sinLatPoint)) *
      DEG,
  };
}

/** 圆圆上的切线航迹角；`direction=1` 顺时针，`-1` 逆时针。 */
export function orbitTrack(center, radiusKm, angleRad, direction = 1) {
  const p = orbitPoint(center, radiusKm, angleRad);
  const q = orbitPoint(center, radiusKm, angleRad + direction * 1e-4);
  const lat1 = p.latitude * RAD;
  const lat2 = q.latitude * RAD;
  const dLon = (q.longitude - p.longitude) * RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * DEG + 360) % 360;
}

/** 固定速度飞完一整圈所需秒数。 */
export function orbitDurationSec(radiusKm, speedKts) {
  const circumferenceKm = 2 * Math.PI * radiusKm;
  return (circumferenceKm / (speedKts * 1.852)) * 3600;
}

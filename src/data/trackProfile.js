/**
 * OpenSky `/tracks/all` → 详情卡高度/速度剖面。
 *
 * OpenSky 的 path 行是 [time, lat, lon, baro_altitude, true_track, on_ground]，
 * 不直接给地速；速度用相邻两点的球面距离 / 时间差推算。这里只做纯数据
 * 转换，不发请求，便于单测。坏点（缺时间/坐标、越界、时间倒序）直接丢弃，
 * 不用 0 或猜测值填空。
 */

const EARTH_RADIUS_M = 6371008.8;
const MAX_PLAUSIBLE_SPEED_KMH = 2000;
const MAX_GAP_SEC = 300;

function haversineM(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * @param {unknown} payload OpenSky /tracks/all JSON
 * @param {{maxPoints?: number}} [options]
 * @returns {Array<{tMs:number, lat:number, lon:number, altM:number|null,
 *   speedKmh:number|null, onGround:boolean}>}
 */
export function trackProfileSeries(payload, { maxPoints = 240 } = {}) {
  const path = Array.isArray(payload?.path) ? payload.path : [];
  const rows = [];
  for (const point of path) {
    if (!Array.isArray(point) || point.length < 5) continue;
    const [timeSec, lat, lon, altM] = point;
    if (![timeSec, lat, lon].every(Number.isFinite)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    rows.push({
      tSec: timeSec,
      lat,
      lon,
      altM: Number.isFinite(altM) ? altM : null,
      onGround: point[5] === true,
      speedKmh: null,
    });
  }
  rows.sort((a, b) => a.tSec - b.tSec);

  const deduped = [];
  for (const row of rows) {
    if (deduped.length && row.tSec === deduped[deduped.length - 1].tSec)
      continue;
    deduped.push(row);
  }

  for (let i = 1; i < deduped.length; i += 1) {
    const prev = deduped[i - 1];
    const cur = deduped[i];
    const dt = cur.tSec - prev.tSec;
    if (dt <= 0 || dt > MAX_GAP_SEC) continue;
    const km = haversineM(prev.lat, prev.lon, cur.lat, cur.lon) / 1000;
    const speed = (km / dt) * 3600;
    if (Number.isFinite(speed) && speed <= MAX_PLAUSIBLE_SPEED_KMH)
      cur.speedKmh = Math.round(speed * 10) / 10;
  }

  const limit = Math.max(2, Math.floor(Number(maxPoints) || 240));
  const step = deduped.length > limit ? Math.ceil(deduped.length / limit) : 1;
  const sampled = [];
  for (let i = 0; i < deduped.length; i += step) sampled.push(deduped[i]);
  const last = deduped[deduped.length - 1];
  if (last && sampled[sampled.length - 1] !== last) sampled.push(last);

  return sampled.map((row) => ({
    tMs: Math.round(row.tSec * 1000),
    lat: row.lat,
    lon: row.lon,
    altM: row.altM,
    speedKmh: row.speedKmh,
    onGround: row.onGround,
  }));
}

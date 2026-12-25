/**
 * 天气台栅格/矢量天气图层（直连同源服务端）：
 *  - cloud：NOAA GMGSI WMS 云图，经 /api/clouds/tile 以 Cesium ImageryLayer 叠加；
 *  - gfs  ：NOAA GFS 1° 10m 风场，经 /api/gfs-wind 取网格后渲染流向箭头。
 *
 * 接口与 hazardLayers 一致：enable/disable/dispose/getState/getActiveCount/
 * getEntityCounts/isActive；默认关闭、开启才请求、失败不留半成品。
 */
import * as Cesium from 'cesium';

export const GFS_WIND_URL = '/api/gfs-wind';
export const CLOUD_TILE_URL = '/api/clouds/tile?band=ir&z={z}&x={x}&y={y}';
export const WEATHER_LAYER_KEYS = Object.freeze(['cloud', 'gfs']);

const FETCH_TIMEOUT_MS = 20_000;
const MAX_ARROWS = 320;
const CLOUD_ALPHA = 0.55;

export function windSpeedMs(uTenths, vTenths) {
  const u = Number(uTenths) / 10;
  const v = Number(vTenths) / 10;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  return Math.hypot(u, v);
}

/** 风速（m/s）→ 箭头颜色。 */
export function windSpeedColorCss(speed) {
  const s = Number(speed);
  if (!Number.isFinite(s)) return '#9aa7b2';
  if (s < 5) return '#7dd3fc';
  if (s < 10) return '#38bdf8';
  if (s < 15) return '#34d399';
  if (s < 20) return '#fbbf24';
  if (s < 25) return '#fb923c';
  return '#f87171';
}

/** 从 GFS meta.times 中挑出当前时刻之前最近的一个有效时间。 */
export function pickWindTime(times, now = Date.now()) {
  const list = Array.isArray(times) ? times : [];
  let best = null;
  let bestTs = -Infinity;
  for (const time of list) {
    const ts = Date.parse(time);
    if (!Number.isFinite(ts) || ts > now) continue;
    if (ts > bestTs) {
      best = time;
      bestTs = ts;
    }
  }
  return best || list[0] || null;
}

/**
 * 将 GFS 1° 网格 u/v（十分之一 m/s）抽样为箭头列表。
 * 网格约定：la1=90, lo1=0, dx=dy=1, 行优先（j=0 为最北行），lon 0..359 转 ±180。
 */
export function sampleWindArrows(grid, { maxArrows = MAX_ARROWS } = {}) {
  const ni = Number(grid?.ni);
  const nj = Number(grid?.nj);
  const la1 = Number(grid?.la1);
  const lo1 = Number(grid?.lo1);
  const dx = Number(grid?.dx);
  const dy = Number(grid?.dy);
  const u = grid?.u;
  const v = grid?.v;
  if (
    !Number.isInteger(ni) ||
    !Number.isInteger(nj) ||
    ni <= 0 ||
    nj <= 0 ||
    !Number.isFinite(la1) ||
    !Number.isFinite(lo1) ||
    !Number.isFinite(dx) ||
    !Number.isFinite(dy) ||
    !Array.isArray(u) ||
    !Array.isArray(v) ||
    u.length < ni * nj ||
    v.length < ni * nj
  ) {
    return [];
  }
  const stride = Math.max(1, Math.ceil(Math.sqrt((ni * nj) / maxArrows)));
  const arrows = [];
  for (let j = 0; j < nj; j += stride) {
    const lat = la1 - j * dy;
    if (lat > 85 || lat < -85) continue;
    for (let i = 0; i < ni; i += stride) {
      const idx = j * ni + i;
      const speed = windSpeedMs(u[idx], v[idx]);
      if (speed == null) continue;
      let lon = lo1 + i * dx;
      if (lon > 180) lon -= 360;
      if (lon < -180) lon += 360;
      const uMs = Number(u[idx]) / 10;
      const vMs = Number(v[idx]) / 10;
      const dirDeg = (Math.atan2(uMs, vMs) * 180) / Math.PI;
      arrows.push({
        lat,
        lon,
        u: uMs,
        v: vMs,
        speed,
        dirDeg: (dirDeg + 360) % 360,
      });
    }
  }
  return arrows;
}

function arrowEnd(arrow, cosLat) {
  const speed = arrow.speed || 1;
  const lenDeg = Math.max(1.4, Math.min(6, speed * 0.22));
  const dLat = (arrow.v / speed) * lenDeg;
  const dLon = ((arrow.u / speed) * lenDeg) / Math.max(0.2, cosLat);
  let lat2 = arrow.lat + dLat;
  let lon2 = arrow.lon + dLon;
  lat2 = Math.max(-89, Math.min(89, lat2));
  if (lon2 > 180) lon2 -= 360;
  if (lon2 < -180) lon2 += 360;
  return [lon2, lat2];
}

const EMPTY_STATE = () => ({
  cloud: { active: false, summary: null },
  gfs: { active: false, summary: null },
});

export function createWeatherLayers({
  viewer,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!viewer?.entities?.add || typeof fetchImpl !== 'function') {
    return {
      async enable() {
        throw new Error('Weather layer unavailable');
      },
      disable() {},
      dispose() {},
      getState: EMPTY_STATE,
      getActiveCount: () => 0,
      getEntityCounts: () => ({ cloud: 0, gfs: 0 }),
      isActive: () => false,
    };
  }

  const state = EMPTY_STATE();
  let cloudLayer = null;
  let gfsEntities = [];
  let arrowSeq = 0;
  let disposed = false;

  const clearGfs = () => {
    for (const entity of gfsEntities) {
      try {
        viewer.entities.remove(entity);
      } catch {
        // 实体可能已被外部销毁；继续清空引用。
      }
    }
    gfsEntities = [];
  };

  const removeCloudLayer = () => {
    if (!cloudLayer) return;
    try {
      viewer.imageryLayers?.remove?.(cloudLayer, true);
    } catch {
      // 图层可能已被外部移除；忽略。
    }
    cloudLayer = null;
  };

  const fetchJson = async (url) => {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res?.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
    const payload = await res.json();
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid weather payload');
    }
    if (payload.ok === false) {
      throw new Error(String(payload.error || 'Weather layer unavailable'));
    }
    return payload;
  };

  async function enable(key) {
    if (disposed) throw new Error('Weather layer disposed');
    if (!WEATHER_LAYER_KEYS.includes(key)) {
      throw new Error(`Unknown weather layer: ${key}`);
    }
    if (key === 'cloud') {
      removeCloudLayer();
      state.cloud = { active: false, summary: null };
      if (!viewer.imageryLayers?.addImageryProvider) {
        throw new Error('Imagery layers unavailable');
      }
      const provider = new Cesium.UrlTemplateImageryProvider({
        url: CLOUD_TILE_URL,
        tilingScheme: new Cesium.WebMercatorTilingScheme(),
        maximumLevel: 6,
        credit: new Cesium.Credit('NOAA GMGSI'),
      });
      cloudLayer = viewer.imageryLayers.addImageryProvider(provider);
      if (cloudLayer) cloudLayer.alpha = CLOUD_ALPHA;
      state.cloud = {
        active: true,
        summary: {
          kind: 'cloud',
          source: 'NOAA GMGSI',
          band: 'ir',
          alpha: CLOUD_ALPHA,
          fetchedAt: new Date().toISOString(),
          stale: false,
          degraded: false,
          error: null,
        },
      };
      return state.cloud.summary;
    }
    clearGfs();
    state.gfs = { active: false, summary: null };
    const meta = await fetchJson(GFS_WIND_URL);
    if (disposed) return null;
    const run = String(meta.run || '');
    const time = pickWindTime(meta.times);
    if (!run || !time) throw new Error('GFS wind run unavailable');
    const params = `?run=${encodeURIComponent(run)}&t=${encodeURIComponent(time)}`;
    const grid = await fetchJson(`${GFS_WIND_URL}${params}`);
    if (disposed) return null;
    const arrows = sampleWindArrows(grid);
    if (!arrows.length) throw new Error('GFS wind grid empty');
    for (const arrow of arrows) {
      const color = Cesium.Color.fromCssColorString(
        windSpeedColorCss(arrow.speed),
      );
      const cosLat = Math.cos((arrow.lat * Math.PI) / 180);
      const [lon2, lat2] = arrowEnd(arrow, cosLat);
      const entity = viewer.entities.add({
        id: `gfs-wind-${arrowSeq}`,
        name: `GFS ${arrow.speed.toFixed(1)} m/s`,
        polyline: {
          positions: [
            Cesium.Cartesian3.fromDegrees(arrow.lon, arrow.lat, 0),
            Cesium.Cartesian3.fromDegrees(lon2, lat2, 0),
          ],
          width: arrow.speed >= 20 ? 2.5 : arrow.speed >= 10 ? 2 : 1.5,
          material: color.withAlpha(0.88),
          arcType: Cesium.ArcType.GEODESIC,
        },
      });
      arrowSeq += 1;
      if (entity) gfsEntities.push(entity);
    }
    const speeds = arrows.map((a) => a.speed);
    let maxSpeed = 0;
    let sum = 0;
    for (const s of speeds) {
      if (s > maxSpeed) maxSpeed = s;
      sum += s;
    }
    state.gfs = {
      active: true,
      summary: {
        kind: 'gfs',
        source: 'NOAA GFS · 1° · 10m wind',
        run,
        time,
        arrows: gfsEntities.length,
        maxSpeedMs: Math.round(maxSpeed * 10) / 10,
        meanSpeedMs: Math.round((sum / arrows.length) * 10) / 10,
        fetchedAt: grid.fetchedAt || meta.fetchedAt || null,
        stale: grid.stale === true || meta.stale === true,
        degraded: grid.degraded === true || meta.degraded === true,
        error: null,
      },
    };
    return state.gfs.summary;
  }

  function disable(key) {
    if (key === 'cloud') {
      removeCloudLayer();
      state.cloud = { active: false, summary: null };
    } else if (key === 'gfs') {
      clearGfs();
      state.gfs = { active: false, summary: null };
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    removeCloudLayer();
    clearGfs();
    state.cloud = { active: false, summary: null };
    state.gfs = { active: false, summary: null };
  }

  return {
    enable,
    disable,
    dispose,
    getState() {
      return {
        cloud: { active: state.cloud.active, summary: state.cloud.summary },
        gfs: { active: state.gfs.active, summary: state.gfs.summary },
      };
    },
    getActiveCount() {
      return Object.values(state).filter((entry) => entry.active).length;
    },
    getEntityCounts() {
      return { cloud: cloudLayer ? 1 : 0, gfs: gfsEntities.length };
    },
    isActive(key) {
      return Boolean(state[key]?.active);
    },
  };
}

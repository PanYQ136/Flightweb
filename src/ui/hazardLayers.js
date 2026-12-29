/**
 * P2：USGS 地震 + NOAA AWC SIGMET 前端图层控制器。
 *
 * 数据口径（全部直连同源服务端，不经 OSIRIS）：
 *  - 地震：GET /api/earthquakes（USGS 2.5+ / 24h）+ GET /api/ssn-quakes
 *    （墨西哥 SSN M2.5+ / 24h），服务端规范化并缓存；前端按「时间差 ≤15s
 *    且距离 ≤75km」去重合并，任一侧失败时另一侧仍可用并标记 partial；
 *  - SIGMET：GET /api/sigmet（NOAA AWC isigmet + airsigmet，服务端规范化并缓存 120s）。
 *
 * 生命周期：
 *  - 默认关闭、boot 零请求；由天气台按钮显式开启；
 *  - 每次开启先清旧实体、拉取一次，成功后写入 Cesium entities 并返回摘要；
 *  - 失败不残留半成品实体，交给天气台就地展示错误；
 *  - 无定时器、无轮询；dispose 移除全部实体。
 */
import * as Cesium from 'cesium';
import { createEntityHorizonCuller } from '../view/horizonCulling.js';

export const EARTHQUAKE_URL = '/api/earthquakes';
export const SSN_QUAKES_URL = '/api/ssn-quakes';
export const SIGMET_URL = '/api/sigmet';
const QUAKE_DEDUPE_WINDOW_MS = 15_000;
const QUAKE_DEDUPE_DISTANCE_KM = 75;

const FETCH_TIMEOUT_MS = 12_000;
const QUAKE_LABEL_MAX_RANGE_M = 12_000_000;
const SIGMET_LABEL_MAX_RANGE_M = 4_500_000;
const MAX_SUMMARY_ITEMS = 4;

const EARTHQUAKE_PALETTE = Object.freeze({
  tsunami: '#ff453a',
  red: '#ff453a',
  orange: '#ff9f0a',
  yellow: '#ffd60a',
  major: '#ff375f',
  moderate: '#ffb020',
  minor: '#ffe58a',
});

const SIGMET_PALETTE = Object.freeze({
  TS: '#ff5a5f',
  VA: '#c084fc',
  TURB: '#ffb020',
  ICE: '#6bd5ff',
  MTW: '#f6d365',
  OTHER: '#9aa7b2',
});

const SIGMET_HAZARD_ORDER = Object.freeze([
  'TS',
  'VA',
  'TURB',
  'ICE',
  'MTW',
  'OTHER',
]);

const ALERT_RANK = { yellow: 1, orange: 2, red: 3 };

/** 数值字段归一：空串/缺失/非数一律 null（0 保留）。 */
export function toFiniteNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 经纬度有效性（与 osirisLayers 共用的边界校验）。 */
export function validLonLat(lon, lat) {
  return (
    lon != null &&
    lat != null &&
    lon >= -180 &&
    lon <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

/** 截断过长文本并在末尾加省略号。 */
export function truncateText(value, max) {
  const s = String(value || '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}

/** 地震点的颜色（CSS hex）：海啸 > 红/橙/黄预警 > 震级分档。 */
export function earthquakeColorCss(item) {
  const tsunami = toFiniteNumber(item?.tsunami);
  const alert = String(item?.alert || '').toLowerCase();
  if (tsunami === 1) return EARTHQUAKE_PALETTE.tsunami;
  if (alert === 'red') return EARTHQUAKE_PALETTE.red;
  if (alert === 'orange') return EARTHQUAKE_PALETTE.orange;
  if (alert === 'yellow') return EARTHQUAKE_PALETTE.yellow;
  const mag = toFiniteNumber(item?.mag) ?? 0;
  if (mag >= 6) return EARTHQUAKE_PALETTE.major;
  if (mag >= 5) return EARTHQUAKE_PALETTE.moderate;
  if (mag >= 4) return EARTHQUAKE_PALETTE.yellow;
  return EARTHQUAKE_PALETTE.minor;
}

/** 地震点像素直径：随震级线性放大，夹在 5–18px，海啸事件 +3px。 */
export function earthquakePixelSize(item) {
  const mag = toFiniteNumber(item?.mag) ?? 2.5;
  const boost = toFiniteNumber(item?.tsunami) === 1 ? 3 : 0;
  const size = 5 + Math.max(0, mag - 2.5) * 3 + boost;
  return Math.round(Math.max(5, Math.min(18, size)));
}

/** 是否在低缩放级别显示文字标签：海啸 / 黄橙红预警 / M5+。 */
export function isNotableEarthquake(item) {
  const alert = String(item?.alert || '').toLowerCase();
  return (
    toFiniteNumber(item?.tsunami) === 1 ||
    (ALERT_RANK[alert] ?? 0) > 0 ||
    (toFiniteNumber(item?.mag) ?? 0) >= 5
  );
}

/** 过滤并规范化 /api/earthquakes 的 items（丢弃缺坐标/越界条目）。 */
export function validEarthquakeItems(payload) {
  if (!Array.isArray(payload?.items)) return [];
  const out = [];
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') continue;
    const lon = toFiniteNumber(item.lon);
    const lat = toFiniteNumber(item.lat);
    if (!validLonLat(lon, lat)) continue;
    out.push({
      id: String(item.id ?? ''),
      mag: toFiniteNumber(item.mag),
      place: String(item.place ?? '').trim(),
      time: item.time ?? null,
      lat,
      lon,
      depthKm: toFiniteNumber(item.depthKm),
      tsunami: toFiniteNumber(item.tsunami) === 1,
      alert: item.alert ? String(item.alert).toLowerCase() : null,
      sig: String(item.sig ?? '').trim(),
      type: String(item.type ?? '').trim(),
      source: String(item.source || 'USGS').trim() || 'USGS',
    });
  }
  return out;
}

/** 两点球面距离（km，haversine）。 */
export function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad((b.lat ?? 0) - (a.lat ?? 0));
  const dLon = toRad((b.lon ?? 0) - (a.lon ?? 0));
  const lat1 = toRad(a.lat ?? 0);
  const lat2 = toRad(b.lat ?? 0);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * 合并主源（USGS）与补源（SSN）地震：与已收录事件在时间差 ≤windowMs 且
 * 距离 ≤distanceKm 内视为同一次地震，只保留主源条目。
 */
export function mergeEarthquakeItems(
  primary,
  secondary,
  {
    windowMs = QUAKE_DEDUPE_WINDOW_MS,
    distanceKm = QUAKE_DEDUPE_DISTANCE_KM,
  } = {},
) {
  const out = [];
  for (const item of Array.isArray(primary) ? primary : []) out.push(item);
  for (const item of Array.isArray(secondary) ? secondary : []) {
    if (!item) continue;
    const t = Date.parse(item.time || '') || 0;
    const dup = out.some((other) => {
      const ot = Date.parse(other.time || '') || 0;
      if (Math.abs(ot - t) > windowMs) return false;
      return haversineKm(other, item) <= distanceKm;
    });
    if (!dup) out.push(item);
  }
  return out;
}

function quakePriority(item) {
  const alertRank = ALERT_RANK[item.alert] ?? 0;
  return Math.max(
    item.tsunami ? 3 : 0,
    alertRank,
    (item.mag ?? 0) >= 6 ? 2 : (item.mag ?? 0) >= 5 ? 1 : 0,
  );
}

function compareEarthquakes(a, b) {
  const p = quakePriority(b) - quakePriority(a);
  if (p) return p;
  const m = (b.mag ?? 0) - (a.mag ?? 0);
  if (m) return m;
  const at = Date.parse(a.time || '') || 0;
  const bt = Date.parse(b.time || '') || 0;
  return bt - at;
}

function pickQuakeSummary(item) {
  return {
    id: item.id,
    mag: item.mag,
    place: item.place,
    time: item.time,
    depthKm: item.depthKm,
    tsunami: item.tsunami,
    alert: item.alert,
  };
}

/** 地震图层摘要（供天气台面板渲染与探针校验）。 */
export function summarizeEarthquakes(
  payload,
  items = validEarthquakeItems(payload),
) {
  const sorted = [...items].sort(compareEarthquakes);
  const ssnCount = items.filter(
    (q) => String(q.source || '').toUpperCase() === 'SSN',
  ).length;
  return {
    kind: 'earthquakes',
    source: String(payload?.source || 'USGS'),
    fetchedAt: payload?.fetchedAt || null,
    stale: payload?.stale === true,
    partial: payload?.partial === true,
    degraded: payload?.degraded === true,
    error: payload?.error || null,
    truncated: payload?.truncated === true,
    count: items.length,
    usgsCount: items.length - ssnCount,
    ssnCount,
    majorCount: items.filter((q) => (q.mag ?? 0) >= 5).length,
    top: sorted.slice(0, MAX_SUMMARY_ITEMS).map(pickQuakeSummary),
  };
}

/** SIGMET hazardGroup 规范化：非法/缺失时回退 OTHER。 */
export function hazardGroupOf(item) {
  const raw = String(item?.hazardGroup || '').toUpperCase();
  if (Object.hasOwn(SIGMET_PALETTE, raw)) return raw;
  const hazard = String(item?.hazard || '').toUpperCase();
  if (hazard.includes('CONVECTIVE') || hazard.includes('TS')) return 'TS';
  if (hazard.includes('ASH') || hazard === 'VA') return 'VA';
  if (hazard.includes('TURB')) return 'TURB';
  if (hazard.includes('ICE') || hazard.includes('ICING')) return 'ICE';
  if (hazard.includes('MTW') || hazard.includes('MOUNTAIN')) return 'MTW';
  return 'OTHER';
}

export function sigmetColorCss(item) {
  return SIGMET_PALETTE[hazardGroupOf(item)];
}

/**
 * 清洗 SIGMET 多边形环：
 *  - 坐标必须是 [lon,lat] 且经纬度合法，否则丢点；
 *  - 少于 3 个有效点的环丢弃；
 *  - 未闭合的环自动补回首点，便于 Cesium 绘制与单测断言。
 */
export function sanitizeSigmetPolygons(polygons) {
  if (!Array.isArray(polygons)) return [];
  const rings = [];
  for (const rawRing of polygons) {
    if (!Array.isArray(rawRing)) continue;
    const clean = [];
    for (const point of rawRing) {
      if (!Array.isArray(point) || point.length < 2) continue;
      const lon = toFiniteNumber(point[0]);
      const lat = toFiniteNumber(point[1]);
      if (!validLonLat(lon, lat)) continue;
      // 连续重复点去掉，避免 Cesium 生成退化边。
      const prev = clean.at(-1);
      if (prev && prev[0] === lon && prev[1] === lat) continue;
      clean.push([lon, lat]);
    }
    if (clean.length < 3) continue;
    const first = clean[0];
    const last = clean.at(-1);
    if (first[0] !== last[0] || first[1] !== last[1]) {
      clean.push([first[0], first[1]]);
    }
    if (clean.length >= 4) rings.push(clean);
  }
  return rings;
}

/** 平面多边形环的近似质心（[lon,lat]），退化时回退顶点平均；用于放标签。 */
export function ringCentroid(ring) {
  if (!Array.isArray(ring) || !ring.length) return null;
  const points = [];
  for (const point of ring) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const lon = toFiniteNumber(point[0]);
    const lat = toFiniteNumber(point[1]);
    if (!validLonLat(lon, lat)) continue;
    points.push([lon, lat]);
  }
  if (!points.length) return null;
  const last = points.at(-1);
  if (
    points.length > 1 &&
    points[0][0] === last[0] &&
    points[0][1] === last[1]
  ) {
    points.pop();
  }
  if (points.length < 3) {
    const sum = points.reduce((a, p) => [a[0] + p[0], a[1] + p[1]], [0, 0]);
    return [sum[0] / points.length, sum[1] / points.length];
  }
  let twiceArea = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const cross = a[0] * b[1] - b[0] * a[1];
    twiceArea += cross;
    cx += (a[0] + b[0]) * cross;
    cy += (a[1] + b[1]) * cross;
  }
  if (Math.abs(twiceArea) < 1e-12) {
    const sum = points.reduce(
      (acc, p) => [acc[0] + p[0], acc[1] + p[1]],
      [0, 0],
    );
    return [sum[0] / points.length, sum[1] / points.length];
  }
  return [cx / (3 * twiceArea), cy / (3 * twiceArea)];
}

/** 过滤并规范化 /api/sigmet 的 items（无有效多边形或坐标的条目不渲染）。 */
export function validSigmetItems(payload) {
  if (!Array.isArray(payload?.items)) return [];
  const out = [];
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') continue;
    const polygons = sanitizeSigmetPolygons(item.polygons);
    if (!polygons.length) continue;
    out.push({
      id: String(item.id ?? ''),
      station: String(item.station ?? '').trim(),
      firId: String(item.firId ?? '').trim(),
      firName: String(item.firName ?? '').trim(),
      hazard: String(item.hazard ?? '').trim(),
      hazardGroup: hazardGroupOf(item),
      validFrom: item.validFrom ?? null,
      validTo: item.validTo ?? null,
      baseFt: toFiniteNumber(item.baseFt),
      topFt: toFiniteNumber(item.topFt),
      speedKt: toFiniteNumber(item.speedKt),
      directionDeg: toFiniteNumber(item.directionDeg),
      dirRaw: String(item.dirRaw ?? '').trim(),
      polygons,
    });
  }
  return out;
}

function hazardRank(group) {
  const index = SIGMET_HAZARD_ORDER.indexOf(group);
  return index < 0 ? SIGMET_HAZARD_ORDER.length : index;
}

function compareSigmet(a, b) {
  const h = hazardRank(a.hazardGroup) - hazardRank(b.hazardGroup);
  if (h) return h;
  const at = Date.parse(a.validFrom || '') || 0;
  const bt = Date.parse(b.validFrom || '') || 0;
  if (bt !== at) return bt - at;
  return a.station.localeCompare(b.station);
}

function pickSigmetSummary(item) {
  return {
    id: item.id,
    station: item.station,
    firId: item.firId,
    firName: item.firName,
    hazard: item.hazard,
    hazardGroup: item.hazardGroup,
    validFrom: item.validFrom,
    validTo: item.validTo,
    baseFt: item.baseFt,
    topFt: item.topFt,
    speedKt: item.speedKt,
    dirRaw: item.dirRaw,
  };
}

function selectSigmetHighlights(items) {
  const sorted = [...items].sort(compareSigmet);
  const picked = [];
  const seenGroups = new Set();
  for (const item of sorted) {
    if (seenGroups.has(item.hazardGroup)) continue;
    seenGroups.add(item.hazardGroup);
    picked.push(item);
    if (picked.length >= MAX_SUMMARY_ITEMS) break;
  }
  for (const item of sorted) {
    if (picked.length >= MAX_SUMMARY_ITEMS) break;
    if (!picked.includes(item)) picked.push(item);
  }
  return picked.map(pickSigmetSummary);
}

/** SIGMET 图层摘要：按 hazardGroup 计数并优先各类型挑一条展示。 */
export function summarizeSigmet(payload, items = validSigmetItems(payload)) {
  const counts = new Map();
  for (const item of items) {
    counts.set(item.hazardGroup, (counts.get(item.hazardGroup) || 0) + 1);
  }
  const hazardCounts = SIGMET_HAZARD_ORDER.filter((group) =>
    counts.has(group),
  ).map((group) => ({ group, count: counts.get(group) || 0 }));
  return {
    kind: 'sigmet',
    source: String(payload?.source || 'NOAA AWC'),
    fetchedAt: payload?.fetchedAt || null,
    stale: payload?.stale === true,
    partial: payload?.partial === true,
    degraded: payload?.degraded === true,
    error: payload?.error || null,
    count: items.length,
    totalUpstream: toFiniteNumber(payload?.totals?.upstream),
    skipped: toFiniteNumber(payload?.totals?.skipped),
    skippedRings: toFiniteNumber(payload?.totals?.skippedRings),
    datelineSkipped: toFiniteNumber(payload?.totals?.datelineSkipped),
    hazardCounts,
    top: selectSigmetHighlights(items),
  };
}

function sigmetLabel(item) {
  const station = item.station || item.firId || 'SIGMET';
  return `${station} ${item.hazardGroup}`;
}

export function createHazardLayers({
  viewer,
  fetchImpl = globalThis.fetch,
} = {}) {
  const emptyState = () => ({
    earthquakes: { active: false, summary: null },
    sigmet: { active: false, summary: null },
  });
  if (!viewer?.entities?.add || typeof fetchImpl !== 'function') {
    return {
      async enable() {
        throw new Error('Hazard layer unavailable');
      },
      disable() {},
      dispose() {},
      getState: emptyState,
      getActiveCount: () => 0,
      getEntityCounts: () => ({ earthquakes: 0, sigmet: 0 }),
      isActive: () => false,
    };
  }

  const state = emptyState();
  const entities = { earthquakes: [], sigmet: [] };
  const horizonCuller = createEntityHorizonCuller({ viewer });
  let disposed = false;

  const clearEntities = (key) => {
    for (const entity of entities[key]) {
      horizonCuller.remove(entity);
      try {
        viewer.entities.remove(entity);
      } catch {
        // 实体可能已被外部销毁；清理继续，确保本地引用不泄漏。
      }
    }
    entities[key] = [];
  };

  const track = (key, entity) => {
    if (entity) entities[key].push(entity);
    return entity;
  };

  const addEarthquakes = (items) => {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const color = Cesium.Color.fromCssColorString(earthquakeColorCss(item));
      const magText = item.mag == null ? 'M?' : `M${item.mag.toFixed(1)}`;
      const name = `${magText} · ${item.place || 'Earthquake'}`;
      const options = {
        id: `hazard-quake-${i}`,
        name,
        position: Cesium.Cartesian3.fromDegrees(item.lon, item.lat, 0),
        point: {
          pixelSize: earthquakePixelSize(item),
          color,
          outlineColor: Cesium.Color.fromCssColorString('#081018'),
          outlineWidth: 1,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      };
      if (isNotableEarthquake(item)) {
        options.label = {
          text: truncateText(name, 42),
          font: '11px "Segoe UI", sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.fromCssColorString('#081018'),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(10, 0),
          horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
            0,
            QUAKE_LABEL_MAX_RANGE_M,
          ),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        };
      }
      const entity = track('earthquakes', viewer.entities.add(options));
      horizonCuller.add(entity, options.position);
    }
    horizonCuller.refresh();
  };

  const addSigmet = (items) => {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const color = Cesium.Color.fromCssColorString(sigmetColorCss(item));
      for (let r = 0; r < item.polygons.length; r += 1) {
        const ring = item.polygons[r];
        const flat = ring.flat();
        const centroid = ringCentroid(ring) || ring[0];
        const options = {
          id: `hazard-sigmet-${i}-${r}`,
          name: sigmetLabel(item),
          position: Cesium.Cartesian3.fromDegrees(centroid[0], centroid[1], 0),
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(
              Cesium.Cartesian3.fromDegreesArray(flat),
            ),
            material: color.withAlpha(0.22),
            outline: true,
            outlineColor: color.withAlpha(0.95),
            outlineWidth: 1.5,
            arcType: Cesium.ArcType.GEODESIC,
          },
        };
        if (r === 0) {
          options.label = {
            text: sigmetLabel(item),
            font: '11px "Segoe UI", sans-serif',
            fillColor: color,
            outlineColor: Cesium.Color.fromCssColorString('#061018'),
            outlineWidth: 3,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            showBackground: true,
            backgroundColor:
              Cesium.Color.fromCssColorString('#061018').withAlpha(0.72),
            backgroundPadding: new Cesium.Cartesian2(4, 2),
            pixelOffset: new Cesium.Cartesian2(0, -4),
            horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
              0,
              SIGMET_LABEL_MAX_RANGE_M,
            ),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          };
        }
        const entity = track('sigmet', viewer.entities.add(options));
        horizonCuller.add(entity, options.position);
      }
    }
    horizonCuller.refresh();
  };

  const fetchJson = async (url) => {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res?.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
    const payload = await res.json();
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid hazard payload');
    }
    if (payload.ok === false || !Array.isArray(payload.items)) {
      throw new Error(String(payload.error || 'Hazard data unavailable'));
    }
    return payload;
  };

  async function enable(key) {
    if (disposed) throw new Error('Hazard layer disposed');
    if (key !== 'earthquakes' && key !== 'sigmet') {
      throw new Error(`Unknown hazard layer: ${key}`);
    }
    clearEntities(key);
    state[key] = { active: false, summary: null };
    if (key === 'earthquakes') {
      const [usgsRes, ssnRes] = await Promise.allSettled([
        fetchJson(EARTHQUAKE_URL),
        fetchJson(SSN_QUAKES_URL),
      ]);
      if (disposed) return null;
      const usgsOk = usgsRes.status === 'fulfilled';
      const ssnOk = ssnRes.status === 'fulfilled';
      if (!usgsOk && !ssnOk) {
        throw usgsRes.reason || new Error('Earthquake data unavailable');
      }
      const usgsItems = usgsOk ? validEarthquakeItems(usgsRes.value) : [];
      const ssnItems = ssnOk ? validEarthquakeItems(ssnRes.value) : [];
      const items = mergeEarthquakeItems(usgsItems, ssnItems);
      addEarthquakes(items);
      const summary = summarizeEarthquakes(
        usgsOk ? usgsRes.value : ssnRes.value,
        items,
      );
      if (!ssnOk && usgsOk) {
        summary.partial = true;
        summary.error = String(
          ssnRes.reason?.message || 'SSN earthquake source unavailable',
        );
      } else if (!usgsOk && ssnOk) {
        summary.partial = true;
        summary.error = String(
          usgsRes.reason?.message || 'USGS earthquake source unavailable',
        );
      }
      state.earthquakes = { active: true, summary };
      return summary;
    }
    const payload = await fetchJson(SIGMET_URL);
    if (disposed) return null;
    const items = validSigmetItems(payload);
    addSigmet(items);
    state.sigmet = {
      active: true,
      summary: summarizeSigmet(payload, items),
    };
    return state[key].summary;
  }

  function disable(key) {
    if (key !== 'earthquakes' && key !== 'sigmet') return;
    clearEntities(key);
    state[key] = { active: false, summary: null };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearEntities('earthquakes');
    clearEntities('sigmet');
    horizonCuller.destroy();
    state.earthquakes = { active: false, summary: null };
    state.sigmet = { active: false, summary: null };
  }

  return {
    enable,
    disable,
    dispose,
    getState() {
      return {
        earthquakes: {
          active: state.earthquakes.active,
          summary: state.earthquakes.summary,
        },
        sigmet: {
          active: state.sigmet.active,
          summary: state.sigmet.summary,
        },
      };
    },
    getActiveCount() {
      return Object.values(state).filter((entry) => entry.active).length;
    },
    getEntityCounts() {
      return {
        earthquakes: entities.earthquakes.length,
        sigmet: entities.sigmet.length,
      };
    },
    isActive(key) {
      return Boolean(state[key]?.active);
    },
  };
}

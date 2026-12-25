/**
 * 天气台扩展灾害/环境图层（直连同源服务端，不经 OSIRIS）：
 *  - fires   ：GET /api/fires          → NASA FIRMS MODIS 24h 火点；
 *  - alerts  ：GET /api/hazard-alerts  → NASA EONET + GDACS + NWS 合并警报；
 *  - ioda    ：GET /api/ioda           → IODA 国家级断网事件（24h）；
 *  - space   ：GET /api/space-weather  → NOAA SWPC Kp / 警报 / 耀斑（仅摘要）；
 *  - sentinel：GET /api/sentinel       → Element84 / Copernicus Sentinel 影像目录。
 *
 * 与 hazardLayers.js 相同的控制器接口：enable/disable/dispose/getState/
 * getActiveCount/getEntityCounts/isActive；默认关闭、开启才请求、失败不残留。
 */
import * as Cesium from 'cesium';
import { createEntityHorizonCuller } from '../view/horizonCulling.js';

export const FIRES_URL = '/api/fires';
export const ALERTS_URL = '/api/hazard-alerts';
export const IODA_URL = '/api/ioda';
export const SPACE_URL = '/api/space-weather';
export const SENTINEL_URL = '/api/sentinel';
export const EXTRA_HAZARD_KEYS = Object.freeze([
  'fires',
  'alerts',
  'ioda',
  'space',
  'sentinel',
]);

const FETCH_TIMEOUT_MS = 15_000;
const LABEL_MAX_RANGE_M = 6_000_000;
const MAX_SUMMARY_ITEMS = 4;
const MAX_FIRE_MARKERS = 600;
const MAX_ALERT_MARKERS = 300;
const MAX_IODA_MARKERS = 120;
const MAX_SENTINEL_SHAPES = 3;
const SENTINEL_QUERY_DAYS = 14;
const SENTINEL_QUERY_RADIUS_DEG = 0.5;

const FIRE_PALETTE = Object.freeze({
  high: '#ff2d2d',
  mid: '#ff6b1a',
  low: '#ffb020',
  minor: '#ffe58a',
});

const ALERT_SEVERITY_COLOR = Object.freeze({
  extreme: '#ff453a',
  red: '#ff453a',
  severe: '#ff6b1a',
  high: '#ff9f0a',
  orange: '#ff9f0a',
  moderate: '#ffd60a',
  green: '#4ade80',
  minor: '#ffe58a',
});

const ALERT_SOURCE_COLOR = Object.freeze({
  eonet: '#38bdf8',
  gdacs: '#ff9f0a',
  nws: '#ff375f',
});

const ALERT_SEVERITY_RANK = Object.freeze({
  extreme: 5,
  red: 5,
  severe: 4,
  high: 3,
  orange: 3,
  moderate: 2,
  green: 1,
  minor: 1,
});

export const IODA_COLOR = '#a78bfa';
export const SENTINEL_COLOR = '#22d3ee';

function toFiniteNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function validLonLat(lon, lat) {
  return (
    lon != null &&
    lat != null &&
    lon >= -180 &&
    lon <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

function truncateText(value, max) {
  const s = String(value || '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}

/* -------------------------------- fires -------------------------------- */

/** 火点颜色：按 FRP（MW）分档。 */
export function fireColorCss(item) {
  const frp = toFiniteNumber(item?.frp) ?? 0;
  if (frp >= 100) return FIRE_PALETTE.high;
  if (frp >= 30) return FIRE_PALETTE.mid;
  if (frp >= 10) return FIRE_PALETTE.low;
  return FIRE_PALETTE.minor;
}

/** 规范化 /api/fires 条目，丢弃缺坐标/越界项。 */
export function validFireItems(payload) {
  if (!Array.isArray(payload?.items)) return [];
  const out = [];
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') continue;
    const lon = toFiniteNumber(item.lon);
    const lat = toFiniteNumber(item.lat);
    if (!validLonLat(lon, lat)) continue;
    out.push({
      id: String(item.id ?? ''),
      lat,
      lon,
      frp: toFiniteNumber(item.frp),
      brightness: toFiniteNumber(item.brightness),
      confidence: toFiniteNumber(item.confidence),
      satellite: String(item.satellite ?? '').trim(),
      time: item.time ?? null,
    });
  }
  return out;
}

/** 取 FRP 最高的前 max 条用于地图渲染（全局 24h 火点可达数千条）。 */
export function selectFireMarkers(items, max = MAX_FIRE_MARKERS) {
  return [...(Array.isArray(items) ? items : [])]
    .sort((a, b) => (b.frp ?? 0) - (a.frp ?? 0))
    .slice(0, Math.max(0, max));
}

export function summarizeFires(payload, items = validFireItems(payload)) {
  const sorted = [...items].sort((a, b) => (b.frp ?? 0) - (a.frp ?? 0));
  return {
    kind: 'fires',
    source: 'NASA FIRMS',
    scope: String(payload?.scope || 'global MODIS 24h'),
    fetchedAt: payload?.fetchedAt || null,
    stale: payload?.stale === true,
    degraded: payload?.degraded === true,
    error: payload?.error || null,
    truncated: payload?.truncated === true,
    count: items.length,
    upstream: toFiniteNumber(payload?.totals?.upstream),
    top: sorted.slice(0, MAX_SUMMARY_ITEMS).map((f) => ({
      id: f.id,
      lat: f.lat,
      lon: f.lon,
      frp: f.frp,
      satellite: f.satellite,
      time: f.time,
    })),
  };
}

/* ------------------------------- alerts -------------------------------- */

/** 警报颜色：NWS 严重度 / GDACS 红橙绿优先，缺失时按来源着色。 */
export function alertColorCss(item) {
  const sev = String(item?.severity || '').toLowerCase();
  if (sev && Object.hasOwn(ALERT_SEVERITY_COLOR, sev)) {
    return ALERT_SEVERITY_COLOR[sev];
  }
  const source = String(item?.source || '').toLowerCase();
  return ALERT_SOURCE_COLOR[source] || '#9aa7b2';
}

function alertRank(item) {
  const sev = String(item?.severity || '').toLowerCase();
  return ALERT_SEVERITY_RANK[sev] ?? 0;
}

export function validAlertItems(payload) {
  if (!Array.isArray(payload?.items)) return [];
  const out = [];
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') continue;
    const lon = toFiniteNumber(item.lon);
    const lat = toFiniteNumber(item.lat);
    if (!validLonLat(lon, lat)) continue;
    const url = String(item.url || '').trim();
    out.push({
      id: String(item.id ?? ''),
      source: String(item.source || '')
        .trim()
        .toLowerCase(),
      title: String(item.title ?? '').trim(),
      category: String(item.category ?? '').trim(),
      severity: item.severity ? String(item.severity).toLowerCase() : null,
      lat,
      lon,
      time: item.time ?? null,
      url: /^https?:\/\//i.test(url) ? url : null,
    });
  }
  return out;
}

export function selectAlertMarkers(items, max = MAX_ALERT_MARKERS) {
  const seen = new Set();
  return [...(Array.isArray(items) ? items : [])]
    .sort((a, b) => {
      const r = alertRank(b) - alertRank(a);
      if (r) return r;
      return (Date.parse(b.time || '') || 0) - (Date.parse(a.time || '') || 0);
    })
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    })
    .slice(0, Math.max(0, max));
}

export function summarizeAlerts(payload, items = validAlertItems(payload)) {
  const sorted = selectAlertMarkers(items, MAX_SUMMARY_ITEMS * 2);
  const counts = new Map();
  for (const item of items) {
    counts.set(
      item.source || 'other',
      (counts.get(item.source || 'other') || 0) + 1,
    );
  }
  return {
    kind: 'alerts',
    source: 'EONET · GDACS · NWS',
    fetchedAt: payload?.fetchedAt || null,
    stale: payload?.stale === true,
    partial: payload?.partial === true,
    degraded: payload?.degraded === true,
    error: payload?.error || null,
    count: items.length,
    upstream: toFiniteNumber(payload?.totals?.upstream),
    bySource: [...counts.entries()].map(([source, count]) => ({
      source,
      count,
    })),
    top: sorted.slice(0, MAX_SUMMARY_ITEMS).map((a) => ({
      id: a.id,
      source: a.source,
      title: a.title,
      category: a.category,
      severity: a.severity,
      lat: a.lat,
      lon: a.lon,
      time: a.time,
      url: a.url,
    })),
  };
}

/* -------------------------------- ioda --------------------------------- */

export function validIodaItems(payload) {
  if (!Array.isArray(payload?.items)) return [];
  const out = [];
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') continue;
    const lon = toFiniteNumber(item.lon);
    const lat = toFiniteNumber(item.lat);
    if (!validLonLat(lon, lat)) continue;
    out.push({
      id: String(item.id ?? ''),
      country: String(item.country ?? '').trim(),
      countryName: String(item.countryName || item.country || '').trim(),
      lat,
      lon,
      score: toFiniteNumber(item.score),
      datasource: String(item.datasource ?? '').trim(),
      start: item.start ?? null,
      end: item.end ?? null,
      durationMin: toFiniteNumber(item.durationMin),
    });
  }
  return out;
}

export function summarizeIoda(payload, items = validIodaItems(payload)) {
  const sorted = [...items].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return {
    kind: 'ioda',
    source: 'IODA',
    fetchedAt: payload?.fetchedAt || null,
    stale: payload?.stale === true,
    degraded: payload?.degraded === true,
    error: payload?.error || null,
    count: items.length,
    top: sorted.slice(0, MAX_SUMMARY_ITEMS).map((q) => ({
      id: q.id,
      country: q.country,
      countryName: q.countryName,
      lat: q.lat,
      lon: q.lon,
      score: q.score,
      datasource: q.datasource,
      durationMin: q.durationMin,
    })),
  };
}

/* ------------------------------- space --------------------------------- */

/** 从 SWPC 多行电文里抽出首条结论行（ALERT/WARNING/WATCH/SUMMARY…）。 */
export function spaceAlertHeadline(alert) {
  const message = String(alert?.message || '');
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const hit = lines.find((line) =>
    /^(ALERT|WARNING|WATCH|SUMMARY|CANCEL|EXTENDED)\b/i.test(line),
  );
  return truncateText(hit || lines[0] || alert?.productId || 'SWPC alert', 72);
}

export function summarizeSpace(payload) {
  const kp = payload?.kp && typeof payload.kp === 'object' ? payload.kp : null;
  const alerts = Array.isArray(payload?.alerts) ? payload.alerts : [];
  const flares = Array.isArray(payload?.flares) ? payload.flares : [];
  const kpValue = toFiniteNumber(kp?.value);
  return {
    kind: 'space',
    source: 'NOAA SWPC',
    fetchedAt: payload?.fetchedAt || null,
    stale: payload?.stale === true,
    partial: payload?.partial === true,
    degraded: payload?.degraded === true,
    error: payload?.error || null,
    kp:
      kpValue == null
        ? null
        : {
            value: kpValue,
            time: kp.time || null,
            key: String(kp.key || ''),
            level: String(kp.level || ''),
            color: String(kp.color || '#00e676'),
          },
    alertCount: alerts.length,
    flareCount: flares.length,
    top: alerts.slice(0, MAX_SUMMARY_ITEMS).map((a) => ({
      id: String(a?.id ?? ''),
      productId: String(a?.productId ?? ''),
      issueTime: a?.issueTime ?? null,
      headline: spaceAlertHeadline(a),
    })),
  };
}

/* ------------------------------ sentinel ------------------------------- */

function validBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const [w, s, e, n] = bbox.map((v) => toFiniteNumber(v));
  if (w == null || s == null || e == null || n == null) return null;
  if (!validLonLat(w, s) || !validLonLat(e, n)) return null;
  if (w >= e || s >= n) return null;
  return [w, s, e, n];
}

function safeThumbnail(url) {
  const s = String(url || '').trim();
  if (/^https:\/\//i.test(s)) return s;
  if (s.startsWith('/api/')) return s;
  return null;
}

export function validSentinelItems(payload) {
  if (!Array.isArray(payload?.items)) return [];
  const out = [];
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') continue;
    out.push({
      id: String(item.id ?? ''),
      collection: String(item.collection ?? '').trim(),
      platform: String(item.platform ?? '').trim(),
      datetime: item.datetime ?? null,
      cloudCover: toFiniteNumber(item.cloudCover),
      bbox: validBbox(item.bbox),
      thumbnail: safeThumbnail(item.thumbnail),
    });
  }
  return out;
}

export function summarizeSentinel(
  payload,
  items = validSentinelItems(payload),
) {
  const sorted = [...items].sort(
    (a, b) =>
      (Date.parse(b.datetime || '') || 0) - (Date.parse(a.datetime || '') || 0),
  );
  return {
    kind: 'sentinel',
    source: 'Element84 · Copernicus',
    fetchedAt: payload?.fetchedAt || null,
    stale: payload?.stale === true,
    partial: payload?.partial === true,
    degraded: payload?.degraded === true,
    error: payload?.error || null,
    upstream: String(payload?.upstream ?? ''),
    total: toFiniteNumber(payload?.total),
    query: payload?.query || null,
    count: items.length,
    top: sorted.slice(0, MAX_SUMMARY_ITEMS).map((s) => ({
      id: s.id,
      platform: s.platform,
      collection: s.collection,
      datetime: s.datetime,
      cloudCover: s.cloudCover,
      thumbnail: s.thumbnail,
    })),
  };
}

/* ----------------------------- controller ------------------------------ */

const EMPTY_STATE = () => ({
  fires: { active: false, summary: null },
  alerts: { active: false, summary: null },
  ioda: { active: false, summary: null },
  space: { active: false, summary: null },
  sentinel: { active: false, summary: null },
});

function defaultGetCenter(viewer) {
  const carto = viewer?.camera?.positionCartographic;
  if (!carto) return null;
  const lat = Cesium.Math.toDegrees(carto.latitude);
  const lon = Cesium.Math.toDegrees(carto.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    lat: Math.max(-85, Math.min(85, lat)),
    lon: ((lon + 540) % 360) - 180,
  };
}

export function createExtraHazardLayers({
  viewer,
  fetchImpl = globalThis.fetch,
  getCenter = null,
} = {}) {
  if (!viewer?.entities?.add || typeof fetchImpl !== 'function') {
    return {
      async enable() {
        throw new Error('Hazard layer unavailable');
      },
      disable() {},
      dispose() {},
      getState: EMPTY_STATE,
      getActiveCount: () => 0,
      getEntityCounts: () => ({
        fires: 0,
        alerts: 0,
        ioda: 0,
        space: 0,
        sentinel: 0,
      }),
      isActive: () => false,
    };
  }

  const state = EMPTY_STATE();
  const entities = {
    fires: [],
    alerts: [],
    ioda: [],
    space: [],
    sentinel: [],
  };
  const horizonCuller = createEntityHorizonCuller({ viewer });
  let disposed = false;

  const clearEntities = (key) => {
    for (const entity of entities[key]) {
      horizonCuller.remove(entity);
      try {
        viewer.entities.remove(entity);
      } catch {
        // 实体可能已被外部销毁；继续清空引用。
      }
    }
    entities[key] = [];
  };

  const track = (key, entity) => {
    if (entity) entities[key].push(entity);
    return entity;
  };

  const pointOptions = (id, name, lon, lat, colorHex, pixelSize) => ({
    id,
    name,
    position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
    point: {
      pixelSize,
      color: Cesium.Color.fromCssColorString(colorHex),
      outlineColor: Cesium.Color.fromCssColorString('#081018'),
      outlineWidth: 1,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  const labelOptions = (text, colorHex) => ({
    text: truncateText(text, 42),
    font: '11px "Segoe UI", sans-serif',
    fillColor: Cesium.Color.fromCssColorString(colorHex),
    outlineColor: Cesium.Color.fromCssColorString('#081018'),
    outlineWidth: 3,
    style: Cesium.LabelStyle.FILL_AND_OUTLINE,
    pixelOffset: new Cesium.Cartesian2(10, 0),
    horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
    verticalOrigin: Cesium.VerticalOrigin.CENTER,
    distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
      0,
      LABEL_MAX_RANGE_M,
    ),
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
  });

  const addFires = (items) => {
    const picked = selectFireMarkers(items);
    for (let i = 0; i < picked.length; i += 1) {
      const f = picked[i];
      const color = fireColorCss(f);
      const frp = f.frp == null ? '?' : Math.round(f.frp);
      const options = pointOptions(
        `hazard-fire-${i}`,
        `FRP ${frp} MW · ${f.satellite || 'FIRMS'}`,
        f.lon,
        f.lat,
        color,
        f.frp >= 100 ? 7 : f.frp >= 30 ? 5 : 4,
      );
      if ((f.frp ?? 0) >= 100) {
        options.label = labelOptions(`FRP ${frp} MW`, '#ffd9a8');
      }
      const entity = track('fires', viewer.entities.add(options));
      horizonCuller.add(entity, options.position);
    }
    horizonCuller.refresh();
  };

  const addAlerts = (items) => {
    const picked = selectAlertMarkers(items);
    for (let i = 0; i < picked.length; i += 1) {
      const a = picked[i];
      const color = alertColorCss(a);
      const options = pointOptions(
        `hazard-alert-${i}`,
        `${a.source.toUpperCase()} · ${a.title}`,
        a.lon,
        a.lat,
        color,
        alertRank(a) >= 4 ? 8 : 5,
      );
      if (alertRank(a) >= 4 && a.title) {
        options.label = labelOptions(a.title, color);
      }
      const entity = track('alerts', viewer.entities.add(options));
      horizonCuller.add(entity, options.position);
    }
    horizonCuller.refresh();
  };

  const addIoda = (items) => {
    const picked = [...items]
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, MAX_IODA_MARKERS);
    for (let i = 0; i < picked.length; i += 1) {
      const q = picked[i];
      const options = pointOptions(
        `hazard-ioda-${i}`,
        `${q.countryName || q.country} · ${q.datasource}`,
        q.lon,
        q.lat,
        IODA_COLOR,
        6,
      );
      options.label = labelOptions(q.countryName || q.country, '#ddd6fe');
      const entity = track('ioda', viewer.entities.add(options));
      horizonCuller.add(entity, options.position);
    }
    horizonCuller.refresh();
  };

  const addSentinel = (items) => {
    const shapes = [...items]
      .filter((s) => s.bbox)
      .sort(
        (a, b) =>
          (Date.parse(b.datetime || '') || 0) -
          (Date.parse(a.datetime || '') || 0),
      )
      .slice(0, MAX_SENTINEL_SHAPES);
    for (let i = 0; i < shapes.length; i += 1) {
      const s = shapes[i];
      const [w, south, e, n] = s.bbox;
      const color = Cesium.Color.fromCssColorString(SENTINEL_COLOR);
      const centerLon = (w + e) / 2;
      const centerLat = (south + n) / 2;
      const position = Cesium.Cartesian3.fromDegrees(centerLon, centerLat, 0);
      const entity = track(
        'sentinel',
        viewer.entities.add({
          id: `hazard-sentinel-${i}`,
          name: `${s.platform || 'sentinel'} · ${s.id}`,
          position,
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(
              Cesium.Cartesian3.fromDegreesArray([
                w,
                south,
                e,
                south,
                e,
                n,
                w,
                n,
              ]),
            ),
            material: color.withAlpha(0.07),
            outline: true,
            outlineColor: color.withAlpha(0.9),
            outlineWidth: 1.5,
            arcType: Cesium.ArcType.GEODESIC,
          },
          label: labelOptions(
            `${s.platform || 'sentinel'} · ${String(s.collection || '').replace('sentinel-', 'S')}`,
            '#a5f3fc',
          ),
        }),
      );
      horizonCuller.add(entity, position);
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
    if (payload.ok === false) {
      throw new Error(String(payload.error || 'Hazard data unavailable'));
    }
    return payload;
  };

  async function enable(key) {
    if (disposed) throw new Error('Hazard layer disposed');
    if (!EXTRA_HAZARD_KEYS.includes(key)) {
      throw new Error(`Unknown hazard layer: ${key}`);
    }
    clearEntities(key);
    state[key] = { active: false, summary: null };
    let payload;
    if (key === 'fires') {
      payload = await fetchJson(FIRES_URL);
      if (disposed) return null;
      const items = validFireItems(payload);
      addFires(items);
      state.fires = { active: true, summary: summarizeFires(payload, items) };
      return state.fires.summary;
    }
    if (key === 'alerts') {
      payload = await fetchJson(ALERTS_URL);
      if (disposed) return null;
      const items = validAlertItems(payload);
      addAlerts(items);
      state.alerts = { active: true, summary: summarizeAlerts(payload, items) };
      return state.alerts.summary;
    }
    if (key === 'ioda') {
      payload = await fetchJson(IODA_URL);
      if (disposed) return null;
      const items = validIodaItems(payload);
      addIoda(items);
      state.ioda = { active: true, summary: summarizeIoda(payload, items) };
      return state.ioda.summary;
    }
    if (key === 'space') {
      payload = await fetchJson(SPACE_URL);
      if (disposed) return null;
      state.space = { active: true, summary: summarizeSpace(payload) };
      return state.space.summary;
    }
    const center =
      (typeof getCenter === 'function' ? getCenter() : null) ||
      defaultGetCenter(viewer);
    if (!center) throw new Error('Map center unavailable');
    const url = `${SENTINEL_URL}?lat=${center.lat.toFixed(3)}&lon=${center.lon.toFixed(3)}&days=${SENTINEL_QUERY_DAYS}&r=${SENTINEL_QUERY_RADIUS_DEG}`;
    payload = await fetchJson(url);
    if (disposed) return null;
    const items = validSentinelItems(payload);
    addSentinel(items);
    state.sentinel = {
      active: true,
      summary: summarizeSentinel(payload, items),
    };
    return state.sentinel.summary;
  }

  function disable(key) {
    if (!EXTRA_HAZARD_KEYS.includes(key)) return;
    clearEntities(key);
    state[key] = { active: false, summary: null };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const key of EXTRA_HAZARD_KEYS) {
      clearEntities(key);
      state[key] = { active: false, summary: null };
    }
    horizonCuller.destroy();
  }

  const cloneEntry = (entry) => ({
    active: entry.active,
    summary: entry.summary,
  });

  return {
    enable,
    disable,
    dispose,
    getState() {
      return {
        fires: cloneEntry(state.fires),
        alerts: cloneEntry(state.alerts),
        ioda: cloneEntry(state.ioda),
        space: cloneEntry(state.space),
        sentinel: cloneEntry(state.sentinel),
      };
    },
    getActiveCount() {
      return Object.values(state).filter((entry) => entry.active).length;
    },
    getEntityCounts() {
      return {
        fires: entities.fires.length,
        alerts: entities.alerts.length,
        ioda: entities.ioda.length,
        space: entities.space.length,
        sentinel: entities.sentinel.length,
      };
    },
    isActive(key) {
      return Boolean(state[key]?.active);
    },
  };
}

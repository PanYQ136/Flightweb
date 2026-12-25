/**
 * 天气台纯模型：数据常量、上游响应解析与展示格式化。
 * 不读写 DOM，不持有状态，便于单测与复用。
 */
import * as Cesium from 'cesium';

export const TYPHOON_PROXY_URL = '/api/typhoon';
export const OPEN_METEO_PROXY = '/api/open-meteo?lat={lat}&lon={lon}';
export const CACHE_TTL = 5 * 60 * 1000;
export const DEFAULT_METAR_ICAO = 'ZBAA';
export const NEAREST_MAX_KM = 300;

// 由 hazards（地震/SIGMET）+ osirisLayers（火点/警报/断网/空间天气/Sentinel）
// 组合控制器统一负责的数据图层键；cloud/gfs/cameras 由独立控制器负责。
export const HAZARD_CONTROLLER_KEYS = [
  'earthquakes',
  'sigmet',
  'fires',
  'alerts',
  'ioda',
  'space',
  'sentinel',
];

export const WEATHER_LAYER_ITEMS = [
  ['metar', 'Airport METAR/TAF'],
  ['wind', 'Surface wind'],
  ['route', 'Route weather'],
  ['radar', 'Weather radar'],
  ['typhoon', 'Typhoons'],
  ['earthquakes', 'Earthquakes'],
  ['sigmet', 'Aviation SIGMET'],
  ['fires', 'Active fires'],
  ['alerts', 'Disaster alerts'],
  ['ioda', 'Internet outages'],
  ['space', 'Space weather'],
  ['sentinel', 'Sentinel imagery'],
  ['cloud', 'Cloud imagery'],
  ['gfs', 'GFS wind field'],
  ['cameras', 'Public cameras'],
  ['lightning', 'Lightning'],
];

export const WEATHER_LAYER_GROUPS = [
  {
    id: 'airport-route',
    title: 'Airports & routes',
    keys: ['metar', 'route', 'sigmet', 'typhoon'],
  },
  {
    id: 'weather',
    title: 'Weather layers',
    keys: ['wind', 'radar', 'cloud', 'gfs'],
  },
  {
    id: 'hazards',
    title: 'Hazards & monitoring',
    keys: ['earthquakes', 'fires', 'alerts', 'ioda', 'space', 'sentinel'],
  },
  { id: 'cameras', title: 'Live cameras', keys: ['cameras'] },
  { id: 'unavailable', title: 'Unavailable', keys: ['lightning'] },
];

export const CATEGORY_COLOR = {
  VFR: Cesium.Color.LIME,
  MVFR: Cesium.Color.DODGERBLUE,
  IFR: Cesium.Color.ORANGERED,
  LIFR: Cesium.Color.MAGENTA,
};

export const CATEGORY_ORDER = ['VFR', 'MVFR', 'IFR', 'LIFR'];

function stormCoord(numeric, text, pos, neg) {
  const direct = Number(numeric);
  if (
    numeric !== null &&
    numeric !== undefined &&
    numeric !== '' &&
    Number.isFinite(direct)
  ) {
    return direct;
  }
  if (typeof text === 'number' && Number.isFinite(text)) return text;
  if (typeof text !== 'string') return null;
  const m = text
    .trim()
    .toUpperCase()
    .match(/^(\d+(?:\.\d+)?)\s*([NSEW])$/);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  if (m[2] === pos) return value;
  if (m[2] === neg) return -value;
  return null;
}

/** 解析 NHC 风暴列表为 {name, lat, lon, category}[]；纯函数便于单测。 */
export function parseStorms(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const list = Array.isArray(raw.activeStorms)
    ? raw.activeStorms
    : Array.isArray(raw.storms)
      ? raw.storms
      : [];
  return list
    .map((s) => {
      const lat = stormCoord(s.latitudeNumeric ?? s.lat, s.latitude, 'N', 'S');
      const lon = stormCoord(
        s.longitudeNumeric ?? s.lon,
        s.longitude,
        'E',
        'W',
      );
      const name = String(s.name || s.binNumber || '').trim();
      if (!name || lat === null || lon === null) return null;
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
      return {
        name,
        lat,
        lon,
        category: String(s.classification || s.category || ''),
      };
    })
    .filter(Boolean);
}

function endpointFrom(rawObj, fallback) {
  const obj = rawObj && typeof rawObj === 'object' ? rawObj : null;
  const fallbackObj =
    fallback && typeof fallback === 'object' ? fallback : null;
  const fallbackStr = typeof fallback === 'string' ? fallback : '';
  const pick = (...values) => {
    for (const value of values) {
      const text = String(value ?? '')
        .trim()
        .toUpperCase();
      if (text) return text;
    }
    return '';
  };
  const code = pick(
    obj?.code,
    obj?.iata,
    obj?.icao,
    fallbackObj?.code,
    fallbackObj?.iata,
    fallbackObj?.icao,
    fallbackStr,
  );
  if (!code) return null;
  const icao =
    pick(
      obj?.icao,
      fallbackObj?.icao,
      /^[A-Z0-9]{4}$/.test(code) ? code : '',
    ) || null;
  const iata =
    pick(obj?.iata, fallbackObj?.iata, /^[A-Z]{3}$/.test(code) ? code : '') ||
    null;
  const lat = Number(obj?.lat ?? fallbackObj?.lat);
  const lon = Number(obj?.lon ?? fallbackObj?.lon);
  return {
    code,
    icao,
    iata,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
  };
}

/**
 * 把 getTrackedDetail() 的真实形状归一化为航路两端。
 * queries.js 顶层 origin/destination 是字符串，完整对象在 route.origin/destination；
 * 同时兼容对象写法、单边缺失、同站折返与异步补全中的状态。
 * @returns {{ok: true, origin: object, destination: object} | {ok: false, level: 'info', messageKey: string}}
 */
export function resolveTrackedRoute(detail) {
  if (!detail) {
    return {
      ok: false,
      level: 'info',
      messageKey: 'Select a flight with a known route first',
    };
  }
  const origin = endpointFrom(detail.route?.origin, detail.origin);
  const destination = endpointFrom(
    detail.route?.destination,
    detail.destination,
  );
  if (!origin || !destination) {
    const routeStatus = detail.enrichment?.route;
    if (routeStatus === 'pending' || routeStatus === 'loading') {
      return {
        ok: false,
        level: 'info',
        messageKey: 'Route data is still loading',
      };
    }
    return {
      ok: false,
      level: 'info',
      messageKey:
        origin || destination
          ? 'Tracked flight has incomplete route data'
          : 'Select a flight with a known route first',
    };
  }
  if (origin.code === destination.code) {
    return {
      ok: false,
      level: 'info',
      messageKey: 'Tracked flight has invalid route endpoints',
    };
  }
  return { ok: true, origin, destination };
}

/** 从 Open-Meteo 风响应抽风速/风向；兼容代理投影与原始 current 两种形状。纯函数。 */
export function projectWind(raw) {
  const c = raw?.weather || raw?.current || {};
  const speed = Number.isFinite(c.windSpeedKmh)
    ? c.windSpeedKmh
    : Number.isFinite(c.wind_speed_10m)
      ? c.wind_speed_10m
      : null;
  const dir = Number.isFinite(c.windDirectionDeg)
    ? c.windDirectionDeg
    : Number.isFinite(c.wind_direction_10m)
      ? c.wind_direction_10m
      : null;
  return { speed, dir };
}

export function categoryOf(metar) {
  const raw = String(metar?.category || '').toUpperCase();
  return CATEGORY_ORDER.includes(raw) ? raw : null;
}

export function text(value) {
  if (value == null) return '—';
  const s = String(value).trim();
  return s || '—';
}

export function round(value, digits = 0) {
  return Number.isFinite(value) ? Number(value).toFixed(digits) : '—';
}

export function weatherRow(label, value, doc) {
  const row = doc.createElement('div');
  row.className = 'ws-brief-row';
  const k = doc.createElement('span');
  k.textContent = label;
  const v = doc.createElement('b');
  v.textContent = value;
  row.append(k, v);
  return row;
}

/** 观测时间按本机时区显示，原始 UTC 留在 title，避免面板里出现 ISO 长串。 */
export function formatObserved(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const parts = new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const pick = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`;
}

export function formatAltitudeFt(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value <= 0) return 'SFC';
  return `FL${String(Math.round(value / 100)).padStart(3, '0')}`;
}

/** SIGMET 高度范围：英尺转飞行高度层；测试可直接断言字符串。 */
export function formatAltitudeRange(baseFt, topFt) {
  const base = formatAltitudeFt(baseFt);
  const top = formatAltitudeFt(topFt);
  if (base === '—' && top === '—') return '';
  if (base === '—') return `≤${top}`;
  if (top === '—') return `${base}+`;
  return `${base}–${top}`;
}

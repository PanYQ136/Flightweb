/**
 * R14 / 2026-11-28：天气台（机场实况 + 航路 + 图层）。
 *
 * 数据口径：
 *  - 机场 METAR / TAF：本地 /api/metar、/api/taf（NOAA AWC 公共域，服务端代理）；
 *  - 地表风：Open-Meteo 经 /api/open-meteo（同源代理，5 点采样，明确标注单点近似）；
 *  - 台风：同源 /api/typhoon（服务端代理 NHC CurrentStorms.json）；西太没有
 *    条目时明确提示以 CMA/JTWC 为准，不伪造；
 *  - 雷达：底部“天气”面板内的同一 RainViewer 图层，帧/透明度也在此控制；
 *  - 闪电 / 云图：无免费稳定源，按钮禁用并写明原因，不造假数据。
 *
 * 面板默认隐藏；机场索引动态 import（不进入首屏），所有上游请求只在用户
 * 打开面板或点击图层后发生。dispose 移除全部实体、监听和图层。
 */
import * as Cesium from 'cesium';
import { notifyMapControlsToast } from './toast.js';
import { earthquakeColorCss, sigmetColorCss } from './hazardLayers.js';
import {
  alertColorCss,
  fireColorCss,
  IODA_COLOR,
  SENTINEL_COLOR,
} from './osirisLayers.js';
import { createWeatherLayers } from './weatherLayers.js';
import { createCameraLayer } from './cameraLayer.js';

const TYPHOON_PROXY_URL = '/api/typhoon';
const OPEN_METEO_PROXY = '/api/open-meteo?lat={lat}&lon={lon}';
const CACHE_TTL = 5 * 60 * 1000;
const DEFAULT_METAR_ICAO = 'ZBAA';
// 由 hazards（地震/SIGMET）+ osirisLayers（火点/警报/断网/空间天气/Sentinel）
// 组合控制器统一负责的数据图层键；cloud/gfs/cameras 由本模块独立控制器负责。
const HAZARD_CONTROLLER_KEYS = [
  'earthquakes',
  'sigmet',
  'fires',
  'alerts',
  'ioda',
  'space',
  'sentinel',
];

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

const CATEGORY_COLOR = {
  VFR: Cesium.Color.LIME,
  MVFR: Cesium.Color.DODGERBLUE,
  IFR: Cesium.Color.ORANGERED,
  LIFR: Cesium.Color.MAGENTA,
};

const CATEGORY_ORDER = ['VFR', 'MVFR', 'IFR', 'LIFR'];

function categoryOf(metar) {
  const raw = String(metar?.category || '').toUpperCase();
  return CATEGORY_ORDER.includes(raw) ? raw : null;
}

function text(value) {
  if (value == null) return '—';
  const s = String(value).trim();
  return s || '—';
}

function round(value, digits = 0) {
  return Number.isFinite(value) ? Number(value).toFixed(digits) : '—';
}

function weatherRow(label, value, doc = globalThis.document) {
  const row = doc.createElement('div');
  row.className = 'ws-brief-row';
  const k = document.createElement('span');
  k.textContent = label;
  const v = document.createElement('b');
  v.textContent = value;
  row.append(k, v);
  return row;
}

/** 观测时间按本机时区显示，原始 UTC 留在 title，避免面板里出现 ISO 长串。 */
function formatObserved(value) {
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

function formatAltitudeFt(value) {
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

export function createWeatherSuite({
  viewer,
  host,
  t,
  flights,
  radar,
  hazards,
  doc = globalThis.document,
}) {
  if (!viewer || !host?.appendChild) return { element: null, dispose() {} };
  const panel = doc.createElement('div');
  panel.id = 'weather-suite';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  panel.setAttribute('aria-label', t('Weather station'));
  panel.setAttribute('aria-labelledby', 'ws-title');

  const notify = (msg) => notifyMapControlsToast(msg, doc);

  const mk = (tag, className, content) => {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (content != null) el.textContent = content;
    return el;
  };

  const header = mk('div', 'ws-head');
  const title = mk('b', 'ws-title', t('Weather station'));
  title.id = 'ws-title';
  const activeCount = mk('span', 'ws-active-count', '');
  activeCount.id = 'ws-active-count';
  activeCount.hidden = true;
  const close = mk('button', 'ws-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', t('Close'));
  close.addEventListener('click', () => {
    doc.dispatchEvent(new CustomEvent('weather-suite-dismiss'));
  });
  header.append(title, activeCount, close);

  const airportRow = mk('div', 'ws-airport-row');
  const select = doc.createElement('select');
  select.id = 'ws-airport';
  select.className = 'ws-select';
  select.setAttribute('aria-label', t('Airport'));
  const defaultOption = doc.createElement('option');
  defaultOption.value = DEFAULT_METAR_ICAO;
  defaultOption.textContent = `${DEFAULT_METAR_ICAO} · ${t('Beijing Capital')}`;
  select.appendChild(defaultOption);
  const nearest = mk('button', 'ws-btn ws-airport-near', t('Nearest'));
  nearest.type = 'button';
  nearest.id = 'ws-airport-near';
  airportRow.append(select, nearest);
  const airportHint = mk(
    'p',
    'ws-row-hint ws-airport-hint',
    t('Airport list: China only · Nearest within 300 km'),
  );
  airportHint.id = 'ws-airport-hint';

  const briefing = mk('div', 'ws-briefing');
  briefing.id = 'ws-briefing';
  briefing.hidden = true;
  briefing.setAttribute('aria-live', 'polite');

  const legend = mk('div', 'ws-legend');
  legend.setAttribute('aria-label', t('Flight category legend'));
  for (const cat of CATEGORY_ORDER) {
    const item = mk('span', `ws-legend-item ws-${cat.toLowerCase()}`, cat);
    const dot = mk('i', '', '');
    dot.setAttribute('aria-hidden', 'true');
    item.prepend(dot);
    legend.appendChild(item);
  }

  const layersHead = mk('div', 'ws-layers-head');
  const layersTitle = mk('span', 'ws-section-title', t('Weather layers'));
  const closeLayers = mk(
    'button',
    'ws-btn ws-close-layers',
    t('Close all layers'),
  );
  closeLayers.type = 'button';
  closeLayers.id = 'ws-close-layers';
  closeLayers.disabled = true;
  layersHead.append(layersTitle, closeLayers);
  const layerList = mk('div', 'ws-layer-list');
  const hazardBriefing = mk('div', 'ws-hazard-briefing');
  hazardBriefing.id = 'ws-hazard-briefing';
  hazardBriefing.hidden = true;
  hazardBriefing.setAttribute('aria-live', 'polite');

  const items = [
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
  const LABELS = new Map(items);
  const GROUPS = [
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
  const buttons = new Map();
  const state = Object.fromEntries(items.map(([k]) => [k, false]));
  const layers = { wind: [], typhoon: [], airport: [], route: [] };
  const weatherLayers = createWeatherLayers({ viewer });
  const cameraLayer = createCameraLayer({ viewer, t, host });

  const groupTitles = new Map();
  for (const group of GROUPS) {
    const section = mk('div', 'ws-layer-group');
    section.dataset.group = group.id;
    const head = mk('div', 'ws-group-title', t(group.title));
    groupTitles.set(group.id, head);
    section.appendChild(head);
    for (const key of group.keys) {
      const label = LABELS.get(key);
      const row = mk('div', 'ws-layer-row');
      const b = mk('button', 'ws-btn', t(label));
      b.type = 'button';
      b.id = `ws-${key}`;
      b.title = t(label);
      b.setAttribute('aria-pressed', 'false');
      b.dataset.layer = key;
      if (key === 'lightning') {
        b.disabled = true;
        b.textContent = `${t(label)} · ${t('No stable free source')}`;
        b.title = t('No stable free source');
      }
      const error = mk('p', 'wx-error', '');
      error.hidden = true;
      row.append(b, error);
      if (key === 'route') {
        const hint = mk('p', 'ws-row-hint', '');
        hint.id = 'ws-route-hint';
        hint.hidden = true;
        row.appendChild(hint);
      }
      buttons.set(key, b);
      section.appendChild(row);
    }
    layerList.appendChild(section);
  }
  const routeHint = layerList.querySelector('#ws-route-hint');

  const radarControls = mk('div', 'ws-radar-controls');
  radarControls.hidden = true;
  const radarFrameLabel = mk('label', 'ws-mini-label', t('Frame'));
  const frameSelect = doc.createElement('select');
  frameSelect.id = 'ws-radar-frame';
  frameSelect.className = 'ws-select ws-select-small';
  frameSelect.setAttribute('aria-label', t('Radar frame'));
  const radarOpacityLabel = mk('label', 'ws-mini-label', t('Opacity'));
  const opacity = doc.createElement('input');
  opacity.id = 'ws-radar-opacity';
  opacity.type = 'range';
  opacity.min = '10';
  opacity.max = '100';
  opacity.value = '55';
  opacity.className = 'ws-range';
  opacity.setAttribute('aria-label', t('Radar opacity'));
  radarControls.append(
    radarFrameLabel,
    frameSelect,
    radarOpacityLabel,
    opacity,
  );

  const routeBriefing = mk('div', 'ws-route-briefing');
  routeBriefing.id = 'ws-route-briefing';
  routeBriefing.hidden = true;

  const foot = mk(
    'p',
    'ws-foot',
    t(
      'Sources: NOAA AWC · Open-Meteo · RainViewer · NHC · NASA · GDACS · SWPC · IODA · Sentinel · CCTV. No source = no layer, never synthesized.',
    ),
  );

  panel.append(
    header,
    airportRow,
    airportHint,
    briefing,
    legend,
    layersHead,
    layerList,
    hazardBriefing,
    radarControls,
    routeBriefing,
    foot,
  );

  let airports = [];
  let airportsLoading = false;
  let airportByIcao = new Map();
  let activeAirport = DEFAULT_METAR_ICAO;
  let loadSeq = 0;
  const CACHE_MAX = 128;
  const cache = new Map();

  const clearGroup = (key) => {
    for (const e of layers[key] || []) viewer.entities.remove(e);
    layers[key] = [];
  };
  const clearAll = () => {
    clearGroup('wind');
    clearGroup('typhoon');
    clearGroup('airport');
    clearGroup('route');
  };

  const emitLayersChanged = () => {
    const count = Object.values(state).filter(Boolean).length;
    activeCount.hidden = count === 0;
    activeCount.textContent = count ? t('{n} active', { n: count }) : '';
    closeLayers.disabled = count === 0;
    const Ctor = doc.defaultView?.CustomEvent || globalThis.CustomEvent;
    if (typeof doc.dispatchEvent === 'function' && typeof Ctor === 'function') {
      doc.dispatchEvent(
        new Ctor('weather-layers-changed', { detail: { count } }),
      );
    }
  };

  const syncRouteAvailability = () => {
    const b = buttons.get('route');
    if (!b) return;
    if (state.route) {
      b.disabled = false;
      b.title = t('Route weather');
      routeHint.hidden = true;
      routeHint.textContent = '';
      return;
    }
    const resolved = resolveTrackedRoute(flights?.getTrackedDetail?.());
    if (resolved.ok) {
      b.disabled = false;
      b.title = t('Route weather');
      routeHint.hidden = true;
      routeHint.textContent = '';
      return;
    }
    const pending = resolved.messageKey === 'Route data is still loading';
    b.disabled = !pending;
    b.title = t(resolved.messageKey);
    routeHint.hidden = false;
    routeHint.textContent = t(resolved.messageKey);
  };

  const hazardBadges = (summary) => {
    const badges = [];
    if (summary?.stale) badges.push(['stale', t('stale')]);
    if (summary?.partial) badges.push(['partial', t('partial')]);
    else if (summary?.degraded && !summary.stale) {
      badges.push(['degraded', t('degraded')]);
    }
    return badges;
  };

  const hazardBlockShell = ({ kind, title, subtitle, summary }) => {
    const block = mk('div', 'ws-hazard-block');
    block.dataset.hazard = kind;
    const head = mk('div', 'ws-hazard-head');
    const titles = mk('div', 'ws-hazard-titles');
    titles.append(
      mk('b', 'ws-hazard-title', title),
      mk('span', 'ws-hazard-sub', subtitle),
    );
    head.append(titles);
    for (const [cls, label] of hazardBadges(summary)) {
      const badge = mk('span', `ws-hazard-badge is-${cls}`, label);
      if (summary?.error) badge.title = String(summary.error);
      head.append(badge);
    }
    block.append(head);
    return block;
  };

  const buildQuakeBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'earthquakes',
      title: t('Earthquakes'),
      subtitle: t('USGS + SSN · 2.5+ / 24h'),
      summary,
    });
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const ssnNote = summary?.ssnCount > 0 ? ` · SSN ${summary.ssnCount}` : '';
    block.append(
      mk(
        'div',
        'ws-hazard-meta',
        `${t('Events: {n}', { n: summary?.count ?? 0 })}${ssnNote} · ${t(
          'Major: {n}',
          {
            n: summary?.majorCount ?? 0,
          },
        )} · ${t('Updated {time}', { time: updated })}`,
      ),
    );
    const top = Array.isArray(summary?.top) ? summary.top : [];
    if (!top.length) {
      block.append(mk('p', 'ws-hazard-empty', t('No active events')));
      return block;
    }
    const list = mk('ul', 'ws-hazard-list');
    for (const q of top) {
      const li = mk('li', 'ws-hazard-item');
      const dot = mk('i', 'ws-hazard-dot');
      dot.style.background = earthquakeColorCss(q);
      dot.setAttribute('aria-hidden', 'true');
      const mag = q.mag == null ? 'M?' : `M${q.mag.toFixed(1)}`;
      const depth = q.depthKm == null ? '' : ` · ${Math.round(q.depthKm)} km`;
      const tsunami = q.tsunami ? ` · ${t('Tsunami')}` : '';
      const line = mk(
        'span',
        'ws-hazard-text',
        `${mag} · ${q.place || '—'}${depth}${tsunami}`,
      );
      li.title = [
        q.place,
        q.time ? formatObserved(q.time) : '',
        q.alert ? `alert: ${q.alert}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      li.append(dot, line);
      list.append(li);
    }
    block.append(list);
    return block;
  };

  const buildSigmetBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'sigmet',
      title: t('Aviation SIGMET'),
      subtitle: t('AWC international + CONUS'),
      summary,
    });
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    const skipped =
      (Number.isFinite(summary?.skipped) ? summary.skipped : 0) +
      (Number.isFinite(summary?.skippedRings) ? summary.skippedRings : 0);
    if (skipped > 0) meta.push(t('Skipped: {n}', { n: skipped }));
    meta.push(t('Updated {time}', { time: updated }));
    block.append(mk('div', 'ws-hazard-meta', meta.join(' · ')));
    const counts = Array.isArray(summary?.hazardCounts)
      ? summary.hazardCounts
      : [];
    if (counts.length) {
      const chips = mk('div', 'ws-hazard-chips');
      for (const entry of counts) {
        const chip = mk(
          'span',
          'ws-hazard-chip',
          `${entry.group} ${entry.count}`,
        );
        chip.style.setProperty(
          '--hazard-chip',
          sigmetColorCss({ hazardGroup: entry.group }),
        );
        chips.append(chip);
      }
      block.append(chips);
    }
    const top = Array.isArray(summary?.top) ? summary.top : [];
    if (!top.length) {
      block.append(mk('p', 'ws-hazard-empty', t('No active SIGMET')));
      return block;
    }
    const list = mk('ul', 'ws-hazard-list');
    for (const item of top) {
      const li = mk('li', 'ws-hazard-item');
      const dot = mk('i', 'ws-hazard-dot');
      dot.style.background = sigmetColorCss(item);
      dot.setAttribute('aria-hidden', 'true');
      const station = item.station || item.firId || 'SIGMET';
      const alt = formatAltitudeRange(item.baseFt, item.topFt);
      const line = mk(
        'span',
        'ws-hazard-text',
        `${station} ${item.hazardGroup}${alt ? ` · ${alt}` : ''}`,
      );
      li.title = [
        item.firName,
        item.hazard,
        alt,
        item.validTo ? `valid ${formatObserved(item.validTo)}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      li.append(dot, line);
      list.append(li);
    }
    block.append(list);
    return block;
  };

  const clip = (value, max) => {
    const s = String(value || '').trim();
    return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
  };

  const appendHazardRows = (block, rows, emptyText) => {
    if (!Array.isArray(rows) || !rows.length) {
      block.append(
        mk('p', 'ws-hazard-empty', emptyText || t('No active events')),
      );
      return block;
    }
    const list = mk('ul', 'ws-hazard-list');
    for (const row of rows) {
      const li = mk('li', 'ws-hazard-item');
      const dot = mk('i', 'ws-hazard-dot');
      dot.style.background = row.color || '#9aa7b2';
      dot.setAttribute('aria-hidden', 'true');
      const line = mk('span', 'ws-hazard-text', row.text || '—');
      if (row.title) li.title = row.title;
      li.append(dot, line);
      list.append(li);
    }
    block.append(list);
    return block;
  };

  const buildGenericBlock = ({
    kind,
    title,
    subtitle,
    summary,
    meta,
    rows,
    emptyText,
  }) => {
    const block = hazardBlockShell({ kind, title, subtitle, summary });
    if (meta) block.append(mk('div', 'ws-hazard-meta', meta));
    return appendHazardRows(block, rows, emptyText);
  };

  const buildFiresBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    if (Number.isFinite(summary?.upstream)) {
      meta.push(`Upstream ${summary.upstream}`);
    }
    meta.push(t('Updated {time}', { time: updated }));
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((f) => ({
      color: fireColorCss(f),
      text: `FRP ${f.frp == null ? '?' : Math.round(f.frp)} MW · ${f.satellite || 'MODIS'} · ${formatObserved(f.time) || '—'}`,
      title: f.id ? `#${f.id}` : '',
    }));
    return buildGenericBlock({
      kind: 'fires',
      title: t('Active fires'),
      subtitle: 'NASA FIRMS · MODIS 24h',
      summary,
      meta: meta.join(' · '),
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildAlertsBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const bySource = Object.fromEntries(
      (Array.isArray(summary?.bySource) ? summary.bySource : []).map((e) => [
        e.source,
        e.count,
      ]),
    );
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    for (const source of ['eonet', 'gdacs', 'nws']) {
      if (bySource[source])
        meta.push(`${source.toUpperCase()} ${bySource[source]}`);
    }
    meta.push(t('Updated {time}', { time: updated }));
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((a) => ({
      color: alertColorCss(a),
      text: clip(a.title || a.category || a.id, 68),
      title: [a.category, a.source, a.severity].filter(Boolean).join(' · '),
    }));
    return buildGenericBlock({
      kind: 'alerts',
      title: t('Disaster alerts'),
      subtitle: 'NASA EONET · GDACS · NWS',
      summary,
      meta: meta.join(' · '),
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildIodaBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((q) => {
      const duration = Number.isFinite(q.durationMin)
        ? ` · ${Math.round(q.durationMin)} min`
        : '';
      return {
        color: IODA_COLOR,
        text: `${q.countryName || q.country} · ${Math.round(q.score ?? 0)} · ${q.datasource || '—'}${duration}`,
        title: q.id || '',
      };
    });
    return buildGenericBlock({
      kind: 'ioda',
      title: t('Internet outages'),
      subtitle: 'IODA · country events / 24h',
      summary,
      meta: `${t('Events: {n}', { n: summary?.count ?? 0 })} · ${t('Updated {time}', { time: updated })}`,
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildSpaceBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const kp = summary?.kp;
    const kpText =
      kp && Number.isFinite(Number(kp.value))
        ? `Kp ${Number(kp.value).toFixed(1)} · ${kp.level || kp.key}`
        : 'Kp —';
    const meta = [
      kpText,
      t('Events: {n}', { n: summary?.alertCount ?? 0 }),
      t('Updated {time}', { time: updated }),
    ].join(' · ');
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((a) => ({
      color: kp?.color || '#00e676',
      text: clip(a.headline || a.productId || 'SWPC alert', 68),
      title: [a.productId, formatObserved(a.issueTime)]
        .filter(Boolean)
        .join(' · '),
    }));
    return buildGenericBlock({
      kind: 'space',
      title: t('Space weather'),
      subtitle: 'NOAA SWPC',
      summary,
      meta,
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildSentinelBlock = (summary) => {
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [t('Events: {n}', { n: summary?.count ?? 0 })];
    if (summary?.upstream) meta.push(`Upstream ${summary.upstream}`);
    meta.push(t('Updated {time}', { time: updated }));
    const rows = (Array.isArray(summary?.top) ? summary.top : []).map((s) => {
      const cloud = Number.isFinite(s.cloudCover)
        ? ` · cloud ${Math.round(s.cloudCover)}%`
        : '';
      return {
        color: SENTINEL_COLOR,
        text: `${s.platform || 'sentinel'} · ${formatObserved(s.datetime) || '—'}${cloud}`,
        title: s.id || '',
      };
    });
    return buildGenericBlock({
      kind: 'sentinel',
      title: t('Sentinel imagery'),
      subtitle: 'Element84 · Copernicus',
      summary,
      meta: meta.join(' · '),
      rows,
      emptyText: t('No active events'),
    });
  };

  const buildCloudBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'cloud',
      title: t('Cloud imagery'),
      subtitle: 'NOAA GMGSI',
      summary,
    });
    block.append(mk('div', 'ws-hazard-meta', 'IR · WMS 256px · z≤6'));
    return block;
  };

  const buildGfsBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'gfs',
      title: t('GFS wind field'),
      subtitle: 'NOAA GFS · 1° · 10m wind',
      summary,
    });
    const meta = [
      `run ${formatObserved(summary?.run) || '—'}`,
      `valid ${formatObserved(summary?.time) || '—'}`,
      `vectors ${summary?.arrows ?? 0}`,
      `max ${summary?.maxSpeedMs ?? '—'} m/s`,
    ].join(' · ');
    block.append(mk('div', 'ws-hazard-meta', meta));
    return block;
  };

  const buildCamerasBlock = (summary) => {
    const block = hazardBlockShell({
      kind: 'cameras',
      title: t('Public cameras'),
      subtitle: t('Public webcam catalog'),
      summary,
    });
    const updated = formatObserved(summary?.fetchedAt) || '—';
    const meta = [
      t('Within {km} km: {n}', {
        km: Math.round(summary?.radiusKm ?? 0),
        n: summary?.inRange ?? 0,
      }),
      t('Rendered: {n}', { n: summary?.rendered ?? 0 }),
      t('Updated {time}', { time: updated }),
    ].join(' · ');
    block.append(mk('div', 'ws-hazard-meta', meta));
    const top = Array.isArray(summary?.top) ? summary.top : [];
    if (!top.length) {
      block.append(mk('p', 'ws-hazard-empty', t('No active events')));
    } else {
      const list = mk('ul', 'ws-hazard-list');
      for (const cam of top) {
        const li = mk('li', 'ws-hazard-item');
        const dot = mk('i', 'ws-hazard-dot');
        dot.style.background = cam.feed_url ? '#38bdf8' : '#64748b';
        dot.setAttribute('aria-hidden', 'true');
        const dist = Number.isFinite(cam.distanceKm)
          ? ` · ${cam.distanceKm} km`
          : '';
        const btn = mk(
          'button',
          'ws-cam-btn',
          `${cam.name}${cam.city ? ` · ${cam.city}` : ''}${dist}`,
        );
        btn.type = 'button';
        btn.title = cam.source || cam.name;
        btn.addEventListener('click', () => cameraLayer.openCamera(cam));
        li.append(dot, btn);
        list.append(li);
      }
      block.append(list);
    }
    if (
      Array.isArray(summary?.pendingRegions) &&
      summary.pendingRegions.length
    ) {
      block.append(
        mk(
          'p',
          'ws-hazard-note',
          t('Pending sources: {list}', {
            list: summary.pendingRegions.join(', '),
          }),
        ),
      );
    }
    return block;
  };

  const renderHazardBriefing = () => {
    const current = hazards?.getState?.();
    const wx = weatherLayers.getState();
    const camState = cameraLayer.getState();
    const blocks = [];
    if (current?.earthquakes?.active && current.earthquakes.summary) {
      blocks.push(buildQuakeBlock(current.earthquakes.summary));
    }
    if (current?.sigmet?.active && current.sigmet.summary) {
      blocks.push(buildSigmetBlock(current.sigmet.summary));
    }
    if (current?.fires?.active && current.fires.summary) {
      blocks.push(buildFiresBlock(current.fires.summary));
    }
    if (current?.alerts?.active && current.alerts.summary) {
      blocks.push(buildAlertsBlock(current.alerts.summary));
    }
    if (current?.ioda?.active && current.ioda.summary) {
      blocks.push(buildIodaBlock(current.ioda.summary));
    }
    if (current?.space?.active && current.space.summary) {
      blocks.push(buildSpaceBlock(current.space.summary));
    }
    if (current?.sentinel?.active && current.sentinel.summary) {
      blocks.push(buildSentinelBlock(current.sentinel.summary));
    }
    if (wx.cloud.active && wx.cloud.summary) {
      blocks.push(buildCloudBlock(wx.cloud.summary));
    }
    if (wx.gfs.active && wx.gfs.summary) {
      blocks.push(buildGfsBlock(wx.gfs.summary));
    }
    if (camState.cameras.active && camState.cameras.summary) {
      blocks.push(buildCamerasBlock(camState.cameras.summary));
    }
    hazardBriefing.replaceChildren(...blocks);
    hazardBriefing.hidden = blocks.length === 0;
  };

  const findAirport = (code) =>
    airportByIcao.get(
      String(code || '')
        .trim()
        .toUpperCase(),
    ) || null;

  const populateAirports = (list) => {
    airports = list;
    airportByIcao = new Map();
    for (const a of list) {
      if (a.icao) airportByIcao.set(a.icao.toUpperCase(), a);
      if (a.iata) airportByIcao.set(a.iata.toUpperCase(), a);
    }
    select.replaceChildren();
    for (const a of list) {
      const option = doc.createElement('option');
      option.value = a.icao;
      option.textContent = `${a.icao} · ${a.city || a.name}`;
      select.appendChild(option);
    }
    if (!airportByIcao.has(activeAirport)) {
      const option = doc.createElement('option');
      option.value = activeAirport;
      option.textContent = activeAirport;
      select.prepend(option);
    }
    select.value = activeAirport;
  };

  const ensureAirports = async () => {
    if (airports.length || airportsLoading) return airports;
    airportsLoading = true;
    try {
      const mod = await import('../data/weatherAirports.js');
      populateAirports(mod.WEATHER_AIRPORTS || []);
    } catch {
      /* keep the default airport only */
    } finally {
      airportsLoading = false;
    }
    return airports;
  };

  const cameraAirport = () => {
    const carto = viewer?.camera?.positionCartographic;
    if (!carto || !airports.length) return null;
    const lat = Cesium.Math.toDegrees(carto.latitude);
    const lon = Cesium.Math.toDegrees(carto.longitude);
    let best = null;
    let bestDist = Infinity;
    for (const a of airports) {
      const dLat = (a.lat - lat) * 111;
      const dLon = (a.lon - lon) * 111 * Math.cos((lat * Math.PI) / 180);
      const d = Math.sqrt(dLat * dLat + dLon * dLon);
      if (d < bestDist) {
        bestDist = d;
        best = a;
      }
    }
    return best ? { airport: best, distanceKm: bestDist } : null;
  };
  const NEAREST_MAX_KM = 300;

  const fetchCached = async (key, url, parser) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL) {
      // Refresh LRU position on hit so a frequently used key survives eviction.
      cache.delete(key);
      cache.set(key, hit);
      return hit.value;
    }
    if (hit) cache.delete(key);
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      let code = '';
      try {
        const body = await res.json();
        code = String(body?.errorCode || body?.error || '');
      } catch {
        /* non-JSON error body */
      }
      const err = new Error(`HTTP ${res.status}${code ? ` ${code}` : ''}`);
      err.code =
        res.status === 429
          ? 'rate_limited'
          : res.status === 504 || /timeout/i.test(code)
            ? 'upstream_timeout'
            : 'upstream_error';
      err.status = res.status;
      throw err;
    }
    const value = parser(await res.json());
    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { at: Date.now(), value });
    return value;
  };

  const fetchWeather = async (icao) => {
    const id = String(icao || '')
      .trim()
      .toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(id)) throw new Error('invalid icao');
    const [metarRes, tafRes] = await Promise.all([
      fetch(`/api/metar?icao=${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(8000),
      }).catch(() => null),
      fetch(`/api/taf?icao=${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(8000),
      }).catch(() => null),
    ]);
    const metar = metarRes?.ok ? await metarRes.json() : null;
    const taf = tafRes?.ok ? await tafRes.json() : null;
    return { metar: metar?.metar || null, taf: taf?.taf || null };
  };

  const renderBriefing = (metar, taf, icao) => {
    briefing.replaceChildren();
    for (const e of layers.airport) viewer.entities.remove(e);
    layers.airport = [];
    if (!metar && !taf) {
      briefing.replaceChildren();
      briefing.hidden = true;
      return;
    }
    briefing.hidden = false;
    const head = mk('div', 'ws-brief-head');
    const code = mk('b', 'ws-brief-code', icao);
    const cat = categoryOf(metar);
    if (cat) {
      const badge = mk('span', `ws-cat ws-${cat.toLowerCase()}`, cat);
      head.append(code, badge);
    } else {
      head.appendChild(code);
    }
    if (metar?.raw) {
      const observed = mk(
        'span',
        'ws-observed',
        formatObserved(metar.observedAt),
      );
      observed.title = metar.observedAt || '';
      head.appendChild(observed);
    }
    briefing.appendChild(head);
    if (metar?.raw) briefing.appendChild(mk('p', 'ws-raw', metar.raw));
    if (metar) {
      const grid = mk('div', 'ws-brief-grid');
      grid.append(
        weatherRow(
          t('Wind'),
          `${round(metar.windDirDeg)}° / ${round(metar.windSpeedKt)} kt`,
          doc,
        ),
        weatherRow(t('Visibility'), text(metar.visibilityMi), doc),
        weatherRow(t('Temperature'), `${round(metar.tempC, 1)} °C`, doc),
        weatherRow(t('Dew point'), `${round(metar.dewpointC, 1)} °C`, doc),
        weatherRow(
          t('Clouds'),
          metar.cloudLayers?.length
            ? metar.cloudLayers
                .map((c) => `${text(c.cover)} ${round(c.altitudeFt)} ft`)
                .join(' · ')
            : '—',
          doc,
        ),
      );
      briefing.appendChild(grid);
    }
    if (taf?.raw) {
      const details = doc.createElement('details');
      details.className = 'ws-taf';
      const summary = doc.createElement('summary');
      summary.textContent = t('TAF forecast');
      const pre = mk('pre', 'ws-taf-raw', taf.raw);
      details.append(summary, pre);
      briefing.appendChild(details);
    }
    const airport = findAirport(icao);
    if (airport) {
      const entity = viewer.entities.add({
        id: `ws-airport-${icao}`,
        position: Cesium.Cartesian3.fromDegrees(airport.lon, airport.lat, 0),
        point: {
          pixelSize: 8,
          color: CATEGORY_COLOR[cat] || Cesium.Color.LIGHTGRAY,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
        },
        label: {
          text: `${icao} ${cat || ''}`.trim(),
          showBackground: true,
          font: '12px sans-serif',
          fillColor: CATEGORY_COLOR[cat] || Cesium.Color.WHITE,
        },
      });
      layers.airport.push(entity);
    }
  };

  const loadAirportWeather = async ({ silent = false } = {}) => {
    await ensureAirports();
    const icao = String(select.value || activeAirport).toUpperCase();
    activeAirport = icao;
    const seq = ++loadSeq;
    try {
      const result = await fetchWeather(icao);
      if (seq !== loadSeq || icao !== activeAirport) return null;
      renderBriefing(result.metar, result.taf, icao);
      if (!silent)
        notify(
          result.metar
            ? `${icao} ${categoryOf(result.metar) || ''} ${String(result.metar.raw || '').slice(0, 56)}`
            : t('Airport weather unavailable'),
        );
      const b = buttons.get('metar');
      const active = Boolean(result.metar || result.taf);
      if (b) {
        state.metar = active;
        b.setAttribute('aria-pressed', String(state.metar));
      }
      emitLayersChanged();
      return result;
    } catch {
      if (seq !== loadSeq || icao !== activeAirport) return null;
      renderBriefing(null, null, icao);
      if (!silent) notify(t('Airport weather unavailable'));
      return null;
    }
  };

  const addWindField = async () => {
    clearGroup('wind');
    const c = viewer.camera.positionCartographic;
    const lat = Cesium.Math.toDegrees(c.latitude);
    const lon = Cesium.Math.toDegrees(c.longitude);
    const offsets = [
      [0, 0],
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
    ];
    let drawn = 0;
    await Promise.all(
      offsets.map(async ([dLat, dLon]) => {
        const pLat = Math.max(-80, Math.min(80, lat + dLat));
        const pLon = lon + dLon;
        const url = OPEN_METEO_PROXY.replace('{lat}', pLat.toFixed(3)).replace(
          '{lon}',
          pLon.toFixed(3),
        );
        const key = `wind:${pLat.toFixed(1)},${pLon.toFixed(1)}`;
        let wind;
        try {
          wind = await fetchCached(key, url, projectWind);
        } catch {
          return;
        }
        if (wind.speed == null || wind.dir == null) {
          cache.delete(key);
          return;
        }
        const rad = (wind.dir * Math.PI) / 180;
        const len = Math.max(2000, Math.min(70000, wind.speed * 650));
        const endLat = pLat + (Math.cos(rad) * len) / 111000;
        const endLon =
          pLon +
          (Math.sin(rad) * len) /
            (111000 * Math.max(0.2, Math.cos((pLat * Math.PI) / 180)));
        const line = viewer.entities.add({
          polyline: {
            positions: Cesium.Cartesian3.fromDegreesArray([
              pLon,
              pLat,
              endLon,
              endLat,
            ]),
            width: 3,
            material: Cesium.Color.LIME.withAlpha(0.9),
          },
        });
        const label = viewer.entities.add({
          position: Cesium.Cartesian3.fromDegrees(pLon, pLat, 0),
          label: {
            text: `${Math.round(wind.speed)} km/h · ${Math.round(wind.dir)}°`,
            showBackground: true,
            font: '12px sans-serif',
            fillColor: Cesium.Color.LIME,
          },
        });
        layers.wind.push(line, label);
        drawn += 1;
      }),
    );
    if (!drawn) {
      notify(t('Wind data unavailable'));
      return { ok: false, level: 'error', messageKey: 'Wind data unavailable' };
    }
    notify(t('Wind field: {n} samples', { n: drawn }));
    return { ok: true };
  };

  const addTyphoons = async () => {
    clearGroup('typhoon');
    let storms;
    try {
      storms = await fetchCached('typhoon', TYPHOON_PROXY_URL, parseStorms);
    } catch {
      return {
        ok: false,
        level: 'error',
        messageKey: 'Typhoon data unavailable',
      };
    }
    if (!storms.length) {
      const messageKey =
        'No active storms (NHC); check CMA/JTWC for the western Pacific';
      notify(t(messageKey));
      return { ok: false, level: 'info', messageKey };
    }
    for (const s of storms) {
      layers.typhoon.push(
        viewer.entities.add({
          position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, 0),
          point: {
            pixelSize: 11,
            color: Cesium.Color.ORANGE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
          },
          label: {
            text: `${s.name} ${s.category}`.trim(),
            showBackground: true,
            font: '13px sans-serif',
            fillColor: Cesium.Color.ORANGE,
          },
        }),
      );
    }
    notify(t('Active storms: {n}', { n: storms.length }));
    return { ok: true };
  };

  let routeToken = 0;

  const addRouteWeather = async () => {
    const detail = flights?.getTrackedDetail?.();
    const resolved = resolveTrackedRoute(detail);
    if (!resolved.ok) {
      notify(t(resolved.messageKey));
      return resolved;
    }
    const token = ++routeToken;
    const cancelled = () => ({ ok: false, cancelled: true });
    await ensureAirports();
    if (token !== routeToken) return cancelled();
    const rows = [];
    let loaded = 0;
    for (const endpoint of [resolved.origin, resolved.destination]) {
      const indexed = findAirport(endpoint.icao || endpoint.code);
      const station =
        (endpoint.icao && /^[A-Z0-9]{4}$/.test(endpoint.icao)
          ? endpoint.icao
          : null) ||
        (indexed?.icao && /^[A-Z0-9]{4}$/.test(indexed.icao)
          ? indexed.icao
          : null) ||
        (/^[A-Z0-9]{4}$/.test(endpoint.code) ? endpoint.code : null);
      const display =
        endpoint.iata || indexed?.iata || endpoint.code || station || '—';
      const result = station
        ? await fetchWeather(station).catch(() => null)
        : null;
      // The selected flight may change (or tracking may stop) while the
      // weather requests are in flight; never draw a stale route.
      if (token !== routeToken) return cancelled();
      if (result?.metar || result?.taf) loaded += 1;
      const lat = indexed?.lat ?? endpoint.lat;
      const lon = indexed?.lon ?? endpoint.lon;
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const cat = categoryOf(result?.metar);
        layers.route.push(
          viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
            point: {
              pixelSize: 7,
              color: CATEGORY_COLOR[cat] || Cesium.Color.LIGHTGRAY,
              outlineColor: Cesium.Color.BLACK,
              outlineWidth: 1,
            },
            label: {
              text: `${display} ${cat || ''}`.trim(),
              showBackground: true,
              font: '12px sans-serif',
            },
          }),
        );
      }
      rows.push({
        code:
          display && station && display !== station
            ? `${display} · ${station}`
            : display || station || endpoint.code,
        metar: result?.metar || null,
      });
    }
    if (token !== routeToken) return cancelled();
    if (!loaded) {
      clearGroup('route');
      routeBriefing.hidden = true;
      notify(t('Route weather unavailable'));
      return {
        ok: false,
        level: 'error',
        messageKey: 'Route weather unavailable',
      };
    }
    routeBriefing.replaceChildren();
    routeBriefing.hidden = false;
    const head = mk('div', 'ws-route-head', t('Route weather'));
    routeBriefing.appendChild(head);
    for (const row of rows) {
      const item = mk('div', 'ws-route-row');
      const code = mk('b', '', row.code);
      const cat = categoryOf(row.metar);
      const badge = mk(
        'span',
        `ws-cat ws-${(cat || 'na').toLowerCase()}`,
        cat || t('No data'),
      );
      const raw = mk('span', 'ws-route-raw', row.metar?.raw || t('No data'));
      item.append(code, badge, raw);
      routeBriefing.appendChild(item);
    }
    notify(t('Route weather loaded'));
    return { ok: true };
  };

  const populateRadarFrames = async ({ force = false } = {}) => {
    if (!radar) return;
    const frames = await radar.refreshFrames?.({ force });
    if (!frames?.length) {
      radarControls.hidden = false;
      frameSelect.replaceChildren();
      const option = doc.createElement('option');
      option.value = '';
      option.textContent = t('No radar frames');
      frameSelect.appendChild(option);
      return;
    }
    frameSelect.replaceChildren();
    frames.forEach((f, index) => {
      const option = doc.createElement('option');
      option.value = String(index);
      option.textContent = f.timeMs
        ? new Date(f.timeMs).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })
        : `${index + 1}`;
      frameSelect.appendChild(option);
    });
    const selected = Math.max(0, Number(radar.selectedFrame));
    frameSelect.value = String(
      selected >= 0 ? selected : Math.max(0, frames.length - 1),
    );
    radarControls.hidden = false;
  };

  const syncRadar = async () => {
    const b = buttons.get('radar');
    if (!b) return;
    if (!radar) {
      b.disabled = true;
      b.title = t('Weather radar unavailable');
      return;
    }
    state.radar = Boolean(radar.active);
    b.setAttribute('aria-pressed', String(state.radar));
    radarControls.hidden = !state.radar;
    if (state.radar) await populateRadarFrames();
  };

  const rowErrorState = new Map();
  const paintRowError = (key, message, level) => {
    const b = buttons.get(key);
    if (!b) return;
    let err = b.parentElement?.querySelector('.wx-error');
    if (!err) err = b.nextElementSibling;
    if (err) {
      err.textContent = message;
      err.dataset.level = level;
      err.hidden = false;
    }
  };
  /** spec: {messageKey, params?, level?: 'info'|'error'} 或旧式已翻译字符串 */
  const showRowError = (key, spec = null) => {
    const normalized =
      typeof spec === 'string' || spec == null
        ? { messageKey: spec || 'Weather layer unavailable', level: 'error' }
        : {
            messageKey: spec.messageKey || 'Weather layer unavailable',
            params: spec.params,
            level: spec.level === 'info' ? 'info' : 'error',
          };
    rowErrorState.set(key, normalized);
    paintRowError(
      key,
      t(normalized.messageKey, normalized.params),
      normalized.level,
    );
  };
  const clearRowError = (key) => {
    rowErrorState.delete(key);
    const b = buttons.get(key);
    const err = b?.parentElement?.querySelector('.wx-error');
    if (err) {
      err.hidden = true;
      delete err.dataset.level;
    }
  };

  /** Drop the route overlay whenever tracking is cleared or moved to another
   *  aircraft so stale origin/destination markers never linger on the globe. */
  const resetRouteLayer = () => {
    routeToken += 1;
    clearGroup('route');
    routeBriefing.hidden = true;
    clearRowError('route');
    if (state.route) {
      state.route = false;
      buttons.get('route')?.setAttribute('aria-pressed', 'false');
    }
    syncRouteAvailability();
    emitLayersChanged();
  };
  const routeOwnerWindow = doc.defaultView ?? globalThis.window;
  routeOwnerWindow?.addEventListener(
    'gev:awareness-subject-selected',
    resetRouteLayer,
  );
  routeOwnerWindow?.addEventListener(
    'gev:awareness-subject-cleared',
    resetRouteLayer,
  );
  const onDetailEnrichment = (event) => {
    if (panel.hidden) return;
    const icao24 = event?.detail?.icao24;
    const detail = flights?.getTrackedDetail?.();
    if (!icao24 || detail?.icao24 === icao24) syncRouteAvailability();
  };
  routeOwnerWindow?.addEventListener(
    'gev:detail-enrichment',
    onDetailEnrichment,
  );

  const enable = async (key) => {
    if (key === 'metar') {
      const result = await loadAirportWeather();
      if (result?.metar || result?.taf) return true;
      showRowError(key, { messageKey: 'Airport weather unavailable' });
      return false;
    }
    if (key === 'wind') {
      const result = await addWindField();
      if (!result.ok) showRowError(key, result);
      return result.ok;
    }
    if (key === 'route') {
      const result = await addRouteWeather();
      if (!result.ok && !result.cancelled) showRowError(key, result);
      return result.ok;
    }
    if (key === 'typhoon') {
      const result = await addTyphoons();
      if (!result.ok) showRowError(key, result);
      return result.ok;
    }
    if (HAZARD_CONTROLLER_KEYS.includes(key)) {
      if (!hazards) {
        showRowError(key, t('Hazard layer unavailable'));
        return false;
      }
      try {
        const summary = await hazards.enable(key);
        if (summary) {
          renderHazardBriefing();
          return true;
        }
        showRowError(key, t('Hazard data unavailable'));
        return false;
      } catch {
        renderHazardBriefing();
        showRowError(key, t('Hazard data unavailable'));
        return false;
      }
    }
    if (key === 'cloud' || key === 'gfs') {
      try {
        const summary = await weatherLayers.enable(key);
        renderHazardBriefing();
        if (summary) return true;
        showRowError(key, t('Weather layer unavailable'));
        return false;
      } catch {
        renderHazardBriefing();
        showRowError(key, t('Weather layer unavailable'));
        return false;
      }
    }
    if (key === 'cameras') {
      try {
        const summary = await cameraLayer.enable();
        renderHazardBriefing();
        if (summary) return true;
        showRowError(key, t('Camera data unavailable'));
        return false;
      } catch {
        renderHazardBriefing();
        showRowError(key, t('Camera data unavailable'));
        return false;
      }
    }
    if (key === 'radar') {
      if (!radar) {
        showRowError(key);
        return false;
      }
      const ok = await radar.activate();
      if (!ok) showRowError(key, t('Weather radar unavailable'));
      else {
        await populateRadarFrames();
        radarControls.hidden = false;
      }
      return ok;
    }
    return false;
  };

  const disable = async (key) => {
    if (key === 'metar') {
      for (const e of layers.airport) viewer.entities.remove(e);
      layers.airport = [];
      briefing.hidden = true;
      return;
    }
    if (key === 'wind') clearGroup('wind');
    else if (key === 'typhoon') clearGroup('typhoon');
    else if (key === 'route') {
      clearGroup('route');
      routeBriefing.hidden = true;
    } else if (HAZARD_CONTROLLER_KEYS.includes(key)) {
      hazards?.disable(key);
      renderHazardBriefing();
    } else if (key === 'cloud' || key === 'gfs') {
      weatherLayers.disable(key);
      renderHazardBriefing();
    } else if (key === 'cameras') {
      cameraLayer.disable();
      renderHazardBriefing();
    } else if (key === 'radar' && radar) {
      radar.deactivate();
      radarControls.hidden = true;
    }
  };

  let closingAll = false;
  const onToggle = async (key) => {
    const b = buttons.get(key);
    if (!b || b.disabled || closingAll) return;
    const was = Boolean(state[key]);
    b.disabled = true;
    clearRowError(key);
    try {
      if (was) {
        await disable(key);
        state[key] = false;
      } else {
        state[key] = Boolean(await enable(key));
      }
      b.setAttribute('aria-pressed', String(state[key]));
    } catch {
      state[key] = false;
      b.setAttribute('aria-pressed', 'false');
      showRowError(key, { messageKey: 'Weather layer unavailable' });
    } finally {
      b.disabled = false;
      syncRouteAvailability();
      emitLayersChanged();
    }
  };

  const closeAllLayers = async () => {
    if (closingAll) return;
    const activeKeys = items.map(([key]) => key).filter((key) => state[key]);
    if (!activeKeys.length) {
      emitLayersChanged();
      return;
    }
    closingAll = true;
    closeLayers.disabled = true;
    for (const key of activeKeys) {
      const b = buttons.get(key);
      if (b) b.disabled = true;
      try {
        await disable(key);
      } catch {
        /* keep clearing UI state even if an upstream layer throws */
      }
      state[key] = false;
      b?.setAttribute('aria-pressed', 'false');
      clearRowError(key);
      if (b && key !== 'lightning') {
        b.disabled = false;
        syncRouteAvailability();
      }
    }
    closingAll = false;
    syncRouteAvailability();
    emitLayersChanged();
  };

  const handlers = new Map();
  for (const [key] of items) {
    const b = buttons.get(key);
    if (b.disabled) continue;
    const handler = () => void onToggle(key);
    handlers.set(key, handler);
    b.addEventListener('click', handler);
  }
  closeLayers.addEventListener('click', () => void closeAllLayers());

  select.addEventListener('change', () => {
    activeAirport = String(select.value || DEFAULT_METAR_ICAO).toUpperCase();
    if (state.metar) void loadAirportWeather({ silent: true });
  });
  nearest.addEventListener('click', async () => {
    await ensureAirports();
    const nearestHit = cameraAirport();
    if (!nearestHit) {
      notify(t('Move the camera to an airport area first'));
      return;
    }
    if (nearestHit.distanceKm > NEAREST_MAX_KM) {
      notify(t('No airport within 300 km (China airport list only)'));
      return;
    }
    activeAirport = nearestHit.airport.icao;
    select.value = nearestHit.airport.icao;
    if (state.metar) void loadAirportWeather({ silent: true });
  });
  frameSelect.addEventListener('change', async () => {
    if (!radar) return;
    const index = Number(frameSelect.value);
    if (!Number.isFinite(index)) return;
    await radar.setFrame(index);
    if (!radar.active) await radar.activate(index);
    state.radar = Boolean(radar.active);
    buttons.get('radar')?.setAttribute('aria-pressed', String(state.radar));
    emitLayersChanged();
  });
  opacity.addEventListener('input', () => {
    radar?.setOpacity(Number(opacity.value) / 100);
  });

  // 面板首次显示时才请求机场索引（动态 import），不占 boot。
  let airportsRequested = false;
  const observer = new MutationObserver(() => {
    if (panel.hidden) return;
    if (!airportsRequested) {
      airportsRequested = true;
      void ensureAirports();
    }
    syncRouteAvailability();
    emitLayersChanged();
    void syncRadar();
  });
  observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });

  host.appendChild(panel);

  return {
    element: panel,
    toggle() {
      panel.hidden = !panel.hidden;
      return !panel.hidden;
    },
    refresh() {
      panel.setAttribute('aria-label', t('Weather station'));
      title.textContent = t('Weather station');
      close.setAttribute('aria-label', t('Close'));
      select.setAttribute('aria-label', t('Airport'));
      nearest.textContent = t('Nearest');
      closeLayers.textContent = t('Close all layers');
      airportHint.textContent = t(
        'Airport list: China only · Nearest within 300 km',
      );
      for (const group of GROUPS) {
        const head = groupTitles.get(group.id);
        if (head) head.textContent = t(group.title);
      }
      briefing
        .querySelector('.ws-empty')
        ?.replaceChildren(t('Airport weather unavailable'));
      for (const [key, label] of items) {
        const b = buttons.get(key);
        if (!b) continue;
        if (key === 'lightning') {
          b.textContent = `${t(label)} · ${t('No stable free source')}`;
          b.title = t('No stable free source');
        } else {
          b.textContent = t(label);
          b.title = t(label);
        }
      }
      syncRouteAvailability();
      radarFrameLabel.textContent = t('Frame');
      radarOpacityLabel.textContent = t('Opacity');
      for (const [key, stateErr] of rowErrorState) {
        paintRowError(
          key,
          t(stateErr.messageKey, stateErr.params),
          stateErr.level,
        );
      }
      syncRadar();
      renderHazardBriefing();
      emitLayersChanged();
    },
    get hazards() {
      return hazards;
    },
    getActiveLayerCount() {
      return Object.values(state).filter(Boolean).length;
    },
    loadAirportWeather,
    dispose() {
      routeOwnerWindow?.removeEventListener(
        'gev:awareness-subject-selected',
        resetRouteLayer,
      );
      routeOwnerWindow?.removeEventListener(
        'gev:awareness-subject-cleared',
        resetRouteLayer,
      );
      routeOwnerWindow?.removeEventListener(
        'gev:detail-enrichment',
        onDetailEnrichment,
      );
      observer.disconnect();
      clearAll();
      cameraLayer.dispose();
      weatherLayers.dispose();
      hazards?.dispose();
      for (const [key, handler] of handlers)
        buttons.get(key)?.removeEventListener('click', handler);
      select.replaceWith(select.cloneNode(true));
      panel.remove();
    },
  };
}

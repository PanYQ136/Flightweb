/**
 * R14：机场详情面板（对标飞常准 /airport/:code），additive、默认关闭。
 *
 * 数据来源（全部诚实标注，绝不编造）：
 *  - 机场名/坐标/跑道/频率：OurAirports 本地静态库（R12/R13 已入库）
 *  - 机场天气：本地 /api/metar（NOAA，公共领域）
 *  - 附近航班：复用 flights.getNearby(Cesium.Cartesian3.fromDegrees(lon, lat, h),
 *    range, maxCount)。注意 fromDegrees 顺序是 (lon, lat, h)；wgsToGcj(lat, lon)
 *    返回 [lat, lon]。这是"附近航班"近似，不是官方进离港时刻表——UI 明确标注。
 *  - 进离港：OpenSky 认证历史接口 /flights/arrival、/flights/departure，夜间
 *    批处理，只覆盖到昨日；UI 标注“昨日”，不冒充实时时刻表。
 *  - 机位 / 延误返航：Variflight 接口实测匿名 401，无免费源 → 明确显示"源未提供"。
 *
 * 独立容器 #airport-detail；不碰 #map-controls（3 键）与 #command-dock（3 按钮）。
 */
import * as Cesium from 'cesium';
import {
  findOpenAirport,
  airportOpenInfo,
  loadAirport,
} from '../data/generated/airportsOpenAccessor.js';
import { airportNameZh } from '../domain/airportNamesZh.js';
import { esc } from './escape.js';

const NEARBY_RADIUS_M = 100_000; // 机场 100km 内的航班作"附近航班"近似
const NEARBY_LIMIT = 20;

/** 组装面板数据；纯函数便于单测。 */
export function buildAirportView(
  code,
  {
    info = null,
    zhName = null,
    metar = null,
    nearby = [],
    arrivals = null,
    departures = null,
  } = {},
) {
  const icao = String(code || '')
    .trim()
    .toUpperCase();
  return {
    code: icao,
    name: zhName || info?.nameEn || null,
    nameEn: info?.nameEn || null,
    lat: info?.lat ?? null,
    lon: info?.lon ?? null,
    type: info?.type ?? null,
    elevFt: info?.elevFt ?? null,
    runways: info?.runways ?? null,
    frequencies: Array.isArray(info?.frequencies)
      ? info.frequencies.slice(0, 4)
      : [],
    metar,
    nearby: Array.isArray(nearby) ? nearby.slice(0, NEARBY_LIMIT) : [],
    // OpenSky historical arrivals/departures are night-batched: up to yesterday,
    // never a live timetable. `null` means the source failed; `[]` means the
    // source answered and had no rows for that UTC day.
    arrivals: Array.isArray(arrivals) ? arrivals.slice(0, 8) : null,
    departures: Array.isArray(departures) ? departures.slice(0, 8) : null,
    gates: null,
    delays: null,
  };
}

/**
 * E-5：面板 body HTML（独立导出便于单测断言转义）。所有外部数据插值
 * （METAR 原文/类别、跑道、附近航班呼号、频率、缺失说明文案）一律 esc()；
 * 坐标/距离/高度为数值格式化结果，无注入面。静态模板结构保留 innerHTML。
 */
export function buildAirportBodyHtml(v, t) {
  const missing = () => `— ${t('Source not provided')}`;
  const freq = v.frequencies.length
    ? v.frequencies
        .map((f) => `${f.type || 'VHF'} ${Number(f.mhz).toFixed(3)}`)
        .join(' · ')
    : missing();
  const metarLine = v.metar?.raw
    ? `${esc(v.metar.raw)}${v.metar.category ? ` · ${esc(v.metar.category)}` : ''}`
    : esc(missing());
  const flightsHtml = v.nearby.length
    ? v.nearby
        .map(
          (n) =>
            `<li>${esc(n.callsign || n.id || n.icao24)} · ${Math.round(n.distance / 1000)} km · ${n.altitudeM != null ? Math.round(n.altitudeM) + ' m' : '—'}</li>`,
        )
        .join('')
    : `<li>${esc(t('No aircraft nearby'))}</li>`;
  const hhmm = (epochSec) => {
    const ms = Number(epochSec) * 1000;
    if (!Number.isFinite(ms)) return '—';
    try {
      return new Date(ms).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    } catch {
      return '—';
    }
  };
  const historyRows = (rows) => {
    if (rows === null) return `<li>${esc(missing())}</li>`;
    if (rows.length === 0)
      return `<li>${esc(t('No historical flights for yesterday'))}</li>`;
    return rows
      .map(
        (f) =>
          `<li>${esc(f.callsign || f.icao24 || '—')} · ${esc(f.estDepartureAirport || '—')} → ${esc(f.estArrivalAirport || '—')} · ${esc(hhmm(f.lastSeen))}</li>`,
      )
      .join('');
  };
  return `
      <div class="ad-row"><i>${esc(t('Coordinates'))}</i><b>${v.lat != null && v.lon != null ? `${v.lat.toFixed(3)}, ${v.lon.toFixed(3)}` : esc(missing())}</b></div>
      <div class="ad-row"><i>${esc(t('Runways'))}</i><b>${v.runways != null ? esc(v.runways) : esc(missing())}</b></div>
      <div class="ad-row"><i>${esc(t('Airport frequencies (OurAirports)'))}</i><b>${esc(freq)}</b></div>
      <div class="ad-row"><i>${esc(t('Airport weather (METAR)'))}</i><b>${metarLine}</b></div>
      <div class="ad-section"><i>${esc(t('Nearby flights (approximate, within {km} km)', { km: NEARBY_RADIUS_M / 1000 }))}</i><ul>${flightsHtml}</ul></div>
      <div class="ad-section"><i>${esc(t('Historical arrivals (yesterday)'))}</i><ul>${historyRows(v.arrivals)}</ul></div>
      <div class="ad-section"><i>${esc(t('Historical departures (yesterday)'))}</i><ul>${historyRows(v.departures)}</ul></div>
      <div class="ad-row"><i>${esc(t('Gates'))}</i><b>${esc(missing())}</b></div>
      <div class="ad-row"><i>${esc(t('Delays / diversions'))}</i><b>${esc(missing())}</b></div>
      <div class="ad-credit">3D scene: BlueMesh (CC BY-NC 4.0) · codexito (CC BY 4.0) · Apokalips123 (CC BY 4.0)</div>
    `;
}

export function createAirportDetail({
  host,
  viewer,
  flights,
  t,
  onAirport = null,
  onSceneClear = null,
  doc = globalThis.document,
}) {
  if (!host?.appendChild) return { element: null, dispose() {} };
  const root = doc.createElement('div');
  root.id = 'airport-detail';
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', t('Airport details'));

  const head = doc.createElement('div');
  head.className = 'ad-head';
  const title = doc.createElement('strong');
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'ad-close';
  close.textContent = '×';
  close.setAttribute('aria-label', t('Close'));
  head.append(title, close);

  const body = doc.createElement('div');
  body.className = 'ad-body';
  root.append(head, body);
  host.appendChild(root);

  let current = null;

  const paint = (v) => {
    title.textContent = `${v.code}${v.name ? ` · ${v.name}` : ''}`;
    body.innerHTML = buildAirportBodyHtml(v, t);
  };

  /**
   * OpenSky historical movements for one airport/kind. Returns an array when
   * the source answered (even empty), null when it failed — the panel keeps the
   * distinction visible instead of turning a failure into “no flights”.
   */
  const fetchAirportFlights = async (icao, kind) => {
    try {
      const res = await fetch(
        `/api/airport/flights?icao=${encodeURIComponent(icao)}&kind=${kind}&days=1`,
        { signal: AbortSignal.timeout(10000) },
      );
      if (!res.ok) return null;
      const payload = await res.json();
      return Array.isArray(payload?.flights) ? payload.flights : null;
    } catch {
      return null;
    }
  };

  const load = async (code) => {
    const icao = String(code || '')
      .trim()
      .toUpperCase();
    if (!/^[A-Z0-9]{3,4}$/.test(icao)) return false;
    current = icao;
    // 机场库按首字母分片懒加载（约 5 MB 全量，不进首屏关键路径）：面板
    // 只拉当前机场所在分片，之后常驻内存。载入失败降级为空库，面板照常
    // 显示"源未提供"。
    await loadAirport(icao);
    const info = airportOpenInfo(icao) || findOpenAirport(icao);
    const zh = airportNameZh?.(icao) || null;
    // 坐标顺序：OurAirports 存 [lat, lon]；fromDegrees 要 (lon, lat, h)。
    let nearby = [];
    if (
      info &&
      Number.isFinite(info.lat) &&
      Number.isFinite(info.lon) &&
      flights?.getNearby
    ) {
      try {
        const center = Cesium.Cartesian3.fromDegrees(info.lon, info.lat, 0);
        nearby = flights.getNearby(center, NEARBY_RADIUS_M, NEARBY_LIMIT) || [];
      } catch {
        nearby = [];
      }
    }
    let metar = null;
    let arrivals = null;
    let departures = null;
    const metarPromise = (async () => {
      try {
        // 与同文件其它请求一致带上 8 秒超时：上游挂起时面板不能永远等着。
        const res = await fetch(`/api/metar?icao=${encodeURIComponent(icao)}`, {
          signal: AbortSignal.timeout(8000),
        });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    })();
    const historyValues = await Promise.all([
      metarPromise,
      fetchAirportFlights(icao, 'arrival'),
      fetchAirportFlights(icao, 'departure'),
    ]);
    metar = historyValues[0];
    arrivals = historyValues[1];
    departures = historyValues[2];
    if (current !== icao) return true;
    const view = buildAirportView(icao, {
      info,
      zhName: zh,
      metar,
      nearby,
      arrivals,
      departures,
    });
    paint(view);
    root.hidden = false;
    if (Number.isFinite(view.lat) && Number.isFinite(view.lon)) {
      try {
        onAirport?.(view);
      } catch {
        /* scene layer is optional */
      }
    } else {
      try {
        onSceneClear?.();
      } catch {
        /* scene layer is optional */
      }
    }
    return true;
  };

  const onClose = () => {
    root.hidden = true;
    current = null;
    try {
      onSceneClear?.();
    } catch {
      /* scene layer is optional */
    }
  };
  close.addEventListener('click', onClose);

  return {
    element: root,
    load,
    open(code) {
      root.hidden = false;
      if (code) void load(code);
    },
    refresh() {
      root.setAttribute('aria-label', t('Airport details'));
      close.setAttribute('aria-label', t('Close'));
      if (current) void load(current);
    },
    dispose() {
      close.removeEventListener('click', onClose);
      root.remove();
      try {
        onSceneClear?.();
      } catch {
        /* scene layer is optional */
      }
    },
  };
}

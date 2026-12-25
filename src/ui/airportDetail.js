/**
 * R14：机场详情卡 / 机场大屏（对标飞常准 /airport/:code），additive、默认关闭。
 *
 * 数据来源（全部诚实标注，绝不编造）：
 *  - 机场名/坐标/跑道/频率：OurAirports 本地静态库
 *  - 机场天气：本地 /api/metar（NOAA，公共领域）
 *  - 进离港动态：Variflight getAirportFlightBoard；失败时回退 OpenSky
 *    /api/airport/flights 的“近 24h 实际起降”，两种来源永不混标。
 *  - 机场照片：/api/airport-image（Wikimedia Commons 开放授权），无图时降级。
 *  - 附近航班：flights.getNearby 的近似值，不是官方时刻表。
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

/**
 * Project an airport-board response to rows. `null` means the source failed;
 * an empty array means it answered with no flights.
 * @param {unknown} payload
 * @returns {Array<Record<string, unknown>>|null}
 */
export function boardRowsFromPayload(payload) {
  if (payload?.ok !== true) return null;
  return Array.isArray(payload.data) ? payload.data : [];
}

const NEARBY_RADIUS_M = 100_000;
const NEARBY_LIMIT = 20;
const BOARD_LIMIT = 24;
const NOTAM_LIMIT = 80;

/**
 * Combine a caller lifetime signal with a timeout. `AbortSignal.any` is
 * unavailable in Safari < 17.4 / Chromium < 116; without this fallback every
 * airport fetch would throw a TypeError inside try/catch and silently blank
 * all dynamic rows.
 * @param {AbortSignal|undefined} signal
 * @param {number} ms
 * @returns {AbortSignal}
 */
export function withDeadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeout]);
  }
  const controller = new AbortController();
  const cleanup = () => {
    signal.removeEventListener('abort', onAbort);
    timeout.removeEventListener('abort', onTimeout);
  };
  const onAbort = () => {
    cleanup();
    controller.abort(signal.reason);
  };
  const onTimeout = () => {
    cleanup();
    controller.abort(timeout.reason);
  };
  if (signal.aborted) {
    controller.abort(signal.reason);
    return controller.signal;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  timeout.addEventListener('abort', onTimeout, { once: true });
  controller.signal.addEventListener('abort', cleanup, { once: true });
  return controller.signal;
}

/**
 * Project `/api/airport/notam` to the airport card's NOTAM section state.
 * `ok:false` stays an error/empty-source state; it is never turned into
 * “no NOTAMs” because absence and failure mean different things to a pilot.
 * @param {unknown} payload
 */
export function notamViewFromPayload(payload) {
  if (payload?.ok !== true || !Array.isArray(payload.notams)) {
    return {
      notamStatus:
        payload?.error === 'credentials-missing' ? 'unconfigured' : 'error',
      notams: null,
      notamCount: 0,
      notamTruncated: false,
      notamFetchedAt: null,
      notamSource: payload?.source || 'faa-nms',
      notamScope: payload?.scope || null,
    };
  }
  const rows = payload.notams.slice(0, NOTAM_LIMIT);
  return {
    notamStatus: 'ok',
    notams: rows,
    notamCount: Number.isFinite(payload.count) ? payload.count : rows.length,
    notamTruncated: payload.truncated === true,
    notamFetchedAt: payload.fetchedAt || null,
    notamSource: payload.source || 'faa-nms',
    notamScope: payload.scope || null,
  };
}

/** 把 X-Plane ground 响应归一成机场卡需要的少量字段。 */
export function normalizeAirportGround(ground) {
  if (ground?.ok !== true) return null;
  return {
    source: ground.source || 'xplane-gateway',
    runwayIdents: Array.isArray(ground.runways)
      ? ground.runways
          .map((runway) => runway?.ident)
          .filter(Boolean)
          .slice(0, 8)
      : [],
    runwayCount: Number.isFinite(ground.counts?.runways)
      ? ground.counts.runways
      : Array.isArray(ground.runways)
        ? ground.runways.length
        : 0,
    pavementCount: Number.isFinite(ground.counts?.pavements)
      ? ground.counts.pavements
      : Array.isArray(ground.pavements)
        ? ground.pavements.length
        : 0,
    pavementsTotal: Number.isFinite(ground.counts?.pavementsTotal)
      ? ground.counts.pavementsTotal
      : null,
    truncated: ground.truncated === true,
    sceneryId: Number.isFinite(ground.sceneryId) ? ground.sceneryId : null,
  };
}

/** 机场信息折叠区里的 X-Plane 地面摘要行。 */
export function buildAirportGroundRowHtml(ground, t) {
  if (!ground) return '';
  const summary = [
    ground.runwayIdents.length
      ? `${ground.runwayIdents.join(' · ')}`
      : `${ground.runwayCount} ${t('Runways')}`,
    `${ground.pavementCount} ${t('pavements')}${ground.truncated ? ' (truncated)' : ''}`,
  ].join(' · ');
  return `\n      <div class="ad-row" data-ground-row><i>${esc(t('Airport ground (X-Plane Gateway)'))}</i><b>${esc(summary)}</b></div>`;
}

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
    arrivalsSource = null,
    departuresSource = null,
    photo = null,
    photos = null,
    ground = null,
    notams = null,
    notamStatus = null,
    notamCount = null,
    notamTruncated = false,
    notamFetchedAt = null,
    notamSource = null,
    notamScope = null,
    updatedAt = null,
  } = {},
) {
  const icao = String(code || '')
    .trim()
    .toUpperCase();
  const list = Array.isArray(photos)
    ? photos.filter((item) => item?.src).slice(0, 8)
    : [];
  const photoList = list.length ? list : photo?.src ? [photo] : [];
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
    arrivals: Array.isArray(arrivals) ? arrivals.slice(0, BOARD_LIMIT) : null,
    departures: Array.isArray(departures)
      ? departures.slice(0, BOARD_LIMIT)
      : null,
    arrivalsSource: arrivals === null ? null : arrivalsSource,
    departuresSource: departures === null ? null : departuresSource,
    photo: photoList[0] || null,
    photos: photoList,
    ground: normalizeAirportGround(ground),
    notams: Array.isArray(notams) ? notams.slice(0, NOTAM_LIMIT) : null,
    notamStatus: notamStatus || (Array.isArray(notams) ? 'ok' : 'loading'),
    notamCount: Number.isFinite(notamCount)
      ? notamCount
      : Array.isArray(notams)
        ? notams.length
        : 0,
    notamTruncated: notamTruncated === true,
    notamFetchedAt,
    notamSource: notamSource || 'faa-nms',
    notamScope,
    updatedAt,
    gates: null,
    delays: null,
  };
}

/** 把 Variflight 行归一成“进港/离港”视图行；缺失时间保留 null。 */
export function normalizeBoardMovement(row, kind) {
  const isArrival = kind === 'arrival';
  return {
    flightNumber: row?.flightNumber ?? null,
    airlineCode: row?.airlineCode ?? null,
    route: `${row?.departureCode || '—'} → ${row?.arrivalCode || '—'}`,
    plan: (isArrival ? row?.arrPlanHour : row?.depPlanHour) ?? null,
    estimated: (isArrival ? row?.arrEstHour : row?.depEstHour) ?? null,
    actual: (isArrival ? row?.arrActHour : row?.depActHour) ?? null,
    terminal: (isArrival ? row?.arrTerminal : row?.depTerminal) ?? null,
    status: row?.status ?? null,
    actualOnly: false,
    source: 'variflight',
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** OpenSky 秒级时间戳 → HH:mm UTC；非法值 null。 */
export function formatUtcHhmm(timestamp) {
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
}

/** 把 OpenSky 历史行归一成“实际起降”视图行（不冒充计划/预计）。 */
export function normalizeHistoryMovement(row, kind) {
  const isArrival = kind === 'arrival';
  return {
    flightNumber: row?.callsign || row?.icao24 || null,
    airlineCode: null,
    route: `${row?.estDepartureAirport || '—'} → ${row?.estArrivalAirport || '—'}`,
    plan: null,
    estimated: null,
    actual: formatUtcHhmm(isArrival ? row?.lastSeen : row?.firstSeen),
    terminal: null,
    status: null,
    actualOnly: true,
    source: 'opensky',
  };
}

function boardSourceLabel(source, t) {
  if (source === 'variflight') return t('Variflight airport board');
  if (source === 'opensky') return t('Actual movements · OpenSky · last 24h');
  return t('Source unavailable');
}

function timeHtml(label, value, utc = false) {
  return `<span class="ad-time${value ? '' : ' is-missing'}"><i>${esc(label)}</i><b>${value ? `${esc(value)}${utc ? ' UTC' : ''}` : '—'}</b></span>`;
}

function movementRowHtml(row, t) {
  const times = row.actualOnly
    ? timeHtml(t('Actual'), row.actual)
    : [
        timeHtml(t('Plan'), row.plan),
        timeHtml(t('Est.'), row.estimated),
        timeHtml(t('Actual'), row.actual),
      ].join('');
  const status = row.status
    ? `<span class="ad-move-status">${esc(row.status)}</span>`
    : row.terminal
      ? `<span class="ad-move-status">${esc(row.terminal)}</span>`
      : '';
  return `
    <li class="ad-move">
      <div class="ad-move-main">
        <b>${esc(row.flightNumber || '—')}</b>
        <span>${esc(row.route || '—')}</span>
      </div>
      <div class="ad-move-times">${times}</div>
      ${status}
    </li>`;
}

function movementSection(kind, rows, source, t) {
  const isArrival = kind === 'arrival';
  const title = isArrival ? t('Arrivals') : t('Departures');
  const count = Array.isArray(rows) ? rows.length : 0;
  let content;
  if (rows === null) {
    content = `<div class="ad-board-error">${esc(t('Live board unavailable'))}<small>${esc(t('Showing actual movements only when OpenSky is available'))}</small></div>`;
  } else if (!rows.length) {
    content = `<div class="ad-board-empty">${esc(t('No flights in this window'))}</div>`;
  } else {
    content = `<ul class="ad-move-list">${rows.map((row) => movementRowHtml(row, t)).join('')}</ul>`;
  }
  return `
    <section class="ad-board" data-kind="${kind}" aria-label="${esc(title)}">
      <header><h3>${esc(title)} <span>${count}</span></h3><small>${esc(boardSourceLabel(source, t))}</small></header>
      ${content}
    </section>`;
}

function airportPhotoCredit(photo, t) {
  return [photo?.credit?.author, photo?.credit?.license, t('Wikimedia Commons')]
    .filter(Boolean)
    .join(' · ');
}

function airportPhotoHtml(v, t) {
  const photos = Array.isArray(v.photos) && v.photos.length ? v.photos : [];
  if (!photos.length) {
    return `<div class="ad-photo ad-photo-fallback" role="img" aria-label="${esc(t('Photo unavailable'))}">
        <span>${esc(v.code)}</span><small>${esc(t('Photo unavailable'))}</small>
      </div>`;
  }
  if (photos.length === 1) {
    return `<figure class="ad-photo">
        <img src="${esc(photos[0].src)}" alt="${esc(`${v.code} airport photo`)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">
        <figcaption>${esc(airportPhotoCredit(photos[0], t))}</figcaption>
      </figure>`;
  }
  const slides = photos
    .map(
      (
        photo,
        index,
      ) => `<div class="ad-photo-slide" data-credit="${esc(airportPhotoCredit(photo, t))}">
          <img src="${esc(photo.src)}" alt="${esc(`${v.code} airport photo ${index + 1}`)}" loading="${index === 0 ? 'eager' : 'lazy'}" decoding="async" draggable="false" referrerpolicy="no-referrer">
        </div>`,
    )
    .join('');
  return `<figure class="ad-photo has-gallery">
        <div class="ad-photo-track" tabindex="0" aria-label="${esc(t('Airport photos'))}">${slides}</div>
        <button type="button" class="ad-photo-step ad-photo-prev" aria-label="${esc(t('Previous photo'))}">‹</button>
        <button type="button" class="ad-photo-step ad-photo-next" aria-label="${esc(t('Next photo'))}">›</button>
        <span class="ad-photo-count" aria-live="polite">1 / ${photos.length}</span>
        <figcaption class="ad-photo-credit-line">${esc(airportPhotoCredit(photos[0], t))}</figcaption>
      </figure>`;
}

/**
 * Compact UTC timestamp for the NOTAM list. NMS returns ISO strings in UTC and
 * `PERM` for permanent items; invalid values are shown verbatim rather than
 * silently dropped.
 */
export function formatNotamTime(value, t = (key) => key) {
  if (!value) return '—';
  const raw = String(value).trim();
  if (raw.toUpperCase() === 'PERM') return t('Permanent');
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const year = String(date.getUTCFullYear()).slice(-2);
  return `${year}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}Z`;
}

function notamRowHtml(row, t) {
  const windowText = `${formatNotamTime(row.effectiveStart, t)} → ${formatNotamTime(row.effectiveEnd, t)}`;
  const meta = [
    row.icaoLocation || row.location,
    row.affectedFir,
    row.selectionCode,
  ]
    .filter(Boolean)
    .join(' · ');
  const kind = row.classification
    ? `<span class="ad-notam-kind">${esc(row.classification)}</span>`
    : '';
  return `
    <li class="ad-notam-item">
      <div class="ad-notam-top"><b>${esc(row.number || row.id)}</b>${kind}<span class="ad-notam-window">${esc(windowText)}</span></div>
      <p>${esc(row.text)}</p>
      ${meta ? `<small>${esc(meta)}</small>` : ''}
    </li>`;
}

/** One airport-card NOTAM section; exported so escaping can be unit-tested. */
export function buildNotamSectionHtml(v, t) {
  const status = v.notamStatus || 'loading';
  const count = Number.isFinite(v.notamCount) ? v.notamCount : 0;
  let content;
  if (status === 'loading') {
    content = `<div class="ad-notam-loading"><span class="ad-spinner" aria-hidden="true"></span><span>${esc(t('Loading NOTAMs…'))}</span></div>`;
  } else if (status === 'error' || status === 'unconfigured') {
    content = `<div class="ad-notam-empty is-error">${esc(t('NOTAM source unavailable'))}<small>${esc(t('Source unavailable'))}</small></div>`;
  } else if (!Array.isArray(v.notams) || !v.notams.length) {
    content = `<div class="ad-notam-empty">${esc(t('No current NOTAMs returned'))}</div>`;
  } else {
    const truncated = v.notamTruncated
      ? `<div class="ad-notam-truncated">${esc(t('NOTAM list is limited to the first {count}', { count: v.notams.length }))}</div>`
      : '';
    content = `<ul class="ad-notam-list">${v.notams.map((row) => notamRowHtml(row, t)).join('')}</ul>${truncated}`;
  }
  const headerCount = status === 'ok' ? count : '—';
  return `
    <section class="ad-notam" data-notam-section aria-label="${esc(t('NOTAMs'))}">
      <header class="ad-notam-head">
        <h3>${esc(t('NOTAMs'))} <span>${headerCount}</span></h3>
        <small>${esc(t('FAA NMS NOTAM repository'))}</small>
      </header>
      ${content}
      <footer class="ad-notam-note">${esc(t('NMS return only; not a substitute for an official pre-flight briefing'))}</footer>
    </section>`;
}

/**
 * E-5：面板 body HTML（独立导出便于单测断言转义）。所有外部数据插值
 * 一律 esc()；静态模板结构保留 innerHTML。
 */
export function buildAirportBodyHtml(v, t) {
  const missing = () => '—';
  const freq = v.frequencies.length
    ? v.frequencies
        .map((f) => `${f.type || 'VHF'} ${Number(f.mhz).toFixed(3)}`)
        .join(' · ')
    : '';
  const freqRowHtml = freq
    ? `\n      <div class="ad-row"><i>${esc(t('Airport frequencies (OurAirports)'))}</i><b>${esc(freq)}</b></div>`
    : '';
  const groundRowHtml = buildAirportGroundRowHtml(v.ground, t);
  const metarLine = v.metar?.raw
    ? `${esc(v.metar.raw)}${v.metar.category ? ` · ${esc(v.metar.category)}` : ''}`
    : esc(t('METAR unavailable'));
  const flightsHtml = v.nearby.length
    ? v.nearby
        .map(
          (n) =>
            `<li>${esc(n.callsign || n.id || n.icao24)} · ${Math.round(n.distance / 1000)} km · ${n.altitudeM != null ? `${Math.round(n.altitudeM)} m` : '—'}</li>`,
        )
        .join('')
    : `<li>${esc(t('No aircraft nearby'))}</li>`;
  const photoHtml = airportPhotoHtml(v, t);
  const updated = v.updatedAt
    ? `<span class="ad-updated">${esc(t('Updated'))} ${esc(v.updatedAt)}</span>`
    : '';
  return `
      ${photoHtml}
      <div class="ad-summary">
        <span><b>${v.arrivals === null ? 0 : v.arrivals.length}</b> ${esc(t('Arrivals'))}</span>
        <span><b>${v.departures === null ? 0 : v.departures.length}</b> ${esc(t('Departures'))}</span>
        ${updated}
      </div>
      <div class="ad-board-grid">
        ${movementSection('arrival', v.arrivals, v.arrivalsSource, t)}
        ${movementSection('departure', v.departures, v.departuresSource, t)}
      </div>
      ${buildNotamSectionHtml(v, t)}
      <details class="ad-tech">
        <summary>${esc(t('Airport information'))}</summary>
        <div class="ad-row"><i>${esc(t('Coordinates'))}</i><b>${v.lat != null && v.lon != null ? `${v.lat.toFixed(3)}, ${v.lon.toFixed(3)}` : missing()}</b></div>
        <div class="ad-row"><i>${esc(t('Runways'))}</i><b>${v.runways != null ? esc(v.runways) : missing()}</b></div>
        ${groundRowHtml}
        ${freqRowHtml}
        <div class="ad-row"><i>${esc(t('Airport weather (METAR)'))}</i><b>${metarLine}</b></div>
        <div class="ad-section"><i>${esc(t('Nearby flights (approximate, within {km} km)', { km: NEARBY_RADIUS_M / 1000 }))}</i><ul>${flightsHtml}</ul></div>
        <div class="ad-credit">Ground: X-Plane Scenery Gateway (GPL) · Photo: Wikimedia Commons · 3D scene: BlueMesh (CC BY-NC 4.0) · codexito (CC BY 4.0) · Apokalips123 (CC BY 4.0)</div>
      </details>
    `;
}

function loadingBodyHtml(t) {
  return `<div class="ad-loading"><span class="ad-spinner" aria-hidden="true"></span><span>${esc(t('Loading airport board…'))}</span></div>`;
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
  root.classList.add('is-mini');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', t('Airport details'));

  const head = doc.createElement('div');
  head.className = 'ad-head';
  const titleWrap = doc.createElement('div');
  titleWrap.className = 'ad-title-wrap';
  titleWrap.tabIndex = 0;
  titleWrap.setAttribute('role', 'button');
  titleWrap.setAttribute('aria-expanded', 'false');
  const title = doc.createElement('strong');
  title.className = 'ad-title';
  const subtitle = doc.createElement('span');
  subtitle.className = 'ad-subtitle';
  titleWrap.append(title, subtitle);

  const actions = doc.createElement('div');
  actions.className = 'ad-actions';
  const refresh = doc.createElement('button');
  refresh.type = 'button';
  refresh.className = 'ad-action';
  refresh.textContent = '↻';
  refresh.setAttribute('aria-label', t('Refresh'));
  const expand = doc.createElement('button');
  expand.type = 'button';
  expand.className = 'ad-action';
  expand.textContent = '▾';
  expand.setAttribute('aria-label', t('Expand airport board'));
  expand.setAttribute('aria-expanded', 'false');
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'ad-close';
  close.textContent = '×';
  close.setAttribute('aria-label', t('Close'));
  actions.append(refresh, expand, close);

  const body = doc.createElement('div');
  body.className = 'ad-body';
  body.inert = true;
  root.append(head, body);
  head.append(titleWrap, actions);
  host.appendChild(root);

  let current = null;
  let currentView = null;
  let expanded = false;
  let miniOpen = false;
  let miniPinned = false;
  let miniTimer = 0;
  let photoGalleryCleanup = null;
  let loadSeq = 0;
  let loadAbort = null;

  const beginLoad = () => {
    loadAbort?.abort();
    loadAbort = new AbortController();
    return loadAbort.signal;
  };

  const clearMiniTimer = () => {
    if (miniTimer) clearTimeout(miniTimer);
    miniTimer = 0;
  };

  const applyMini = (next) => {
    miniOpen = !!next;
    root.classList.toggle('is-mini', !miniOpen);
    titleWrap.setAttribute('aria-expanded', String(miniOpen));
    body.inert = !miniOpen;
    if (!miniOpen && expanded) setExpanded(false);
  };

  const resetMini = () => {
    clearMiniTimer();
    miniPinned = false;
    applyMini(false);
  };

  const expandMini = ({ pin = false } = {}) => {
    clearMiniTimer();
    if (pin) miniPinned = true;
    if (!miniOpen) applyMini(true);
  };

  const collapseMini = () => {
    clearMiniTimer();
    miniPinned = false;
    if (!miniOpen) return;
    applyMini(false);
  };

  const toggleMini = () => {
    if (!miniOpen) {
      expandMini({ pin: true });
      return;
    }
    if (!miniPinned) {
      miniPinned = true;
      return;
    }
    collapseMini();
  };

  const onMiniEnter = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    clearMiniTimer();
    if (!miniOpen) expandMini();
  };

  const onMiniLeave = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!miniOpen || miniPinned || expanded) return;
    clearMiniTimer();
    miniTimer = setTimeout(() => {
      miniTimer = 0;
      if (!miniPinned && miniOpen && !expanded) collapseMini();
    }, 260);
  };

  const onMiniClick = (event) => {
    if (event.target?.closest?.('button, a, input, select, textarea, label')) {
      return;
    }
    if (expanded) return;
    toggleMini();
  };

  const onMiniKey = (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    toggleMini();
  };

  head.addEventListener('click', onMiniClick);
  titleWrap.addEventListener('keydown', onMiniKey);
  root.addEventListener('pointerenter', onMiniEnter);
  root.addEventListener('pointerleave', onMiniLeave);

  const bindPhotoGallery = () => {
    photoGalleryCleanup?.();
    photoGalleryCleanup = null;
    const gallery = body.querySelector('.ad-photo.has-gallery');
    if (!gallery) return;
    const track = gallery.querySelector('.ad-photo-track');
    const slides = track ? [...track.querySelectorAll('.ad-photo-slide')] : [];
    if (!track || slides.length < 2) return;
    const count = gallery.querySelector('.ad-photo-count');
    const caption = gallery.querySelector('.ad-photo-credit-line');
    const prev = gallery.querySelector('.ad-photo-prev');
    const next = gallery.querySelector('.ad-photo-next');
    let index = 0;
    let drag = null;
    let rafId = 0;

    const paint = () => {
      if (count) count.textContent = `${index + 1} / ${slides.length}`;
      if (caption) caption.textContent = slides[index]?.dataset.credit || '';
    };
    const update = () => {
      const width = track.clientWidth || 1;
      const visible = Math.max(
        0,
        Math.min(slides.length - 1, Math.round(track.scrollLeft / width)),
      );
      if (visible === index) return;
      index = visible;
      paint();
    };
    const goTo = (target) => {
      const bounded = Math.max(0, Math.min(slides.length - 1, target));
      track.scrollTo({ left: bounded * track.clientWidth, behavior: 'smooth' });
    };
    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        update();
      });
    };
    const onPrev = () => goTo(index - 1);
    const onNext = () => goTo(index + 1);
    const onPointerDown = (event) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      drag = { x: event.clientX, left: track.scrollLeft };
      track.classList.add('is-dragging');
      try {
        track.setPointerCapture(event.pointerId);
      } catch {
        /* pointer capture is optional */
      }
    };
    const onPointerMove = (event) => {
      if (!drag) return;
      event.preventDefault();
      track.scrollLeft = drag.left - (event.clientX - drag.x);
    };
    const onPointerEnd = () => {
      if (!drag) return;
      drag = null;
      track.classList.remove('is-dragging');
      goTo(Math.round(track.scrollLeft / (track.clientWidth || 1)));
    };
    const onKey = (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      goTo(index + (event.key === 'ArrowLeft' ? -1 : 1));
    };

    track.addEventListener('scroll', onScroll, { passive: true });
    track.addEventListener('pointerdown', onPointerDown);
    track.addEventListener('pointermove', onPointerMove);
    track.addEventListener('pointerup', onPointerEnd);
    track.addEventListener('pointercancel', onPointerEnd);
    track.addEventListener('keydown', onKey);
    prev?.addEventListener('click', onPrev);
    next?.addEventListener('click', onNext);
    paint();

    photoGalleryCleanup = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      track.removeEventListener('scroll', onScroll);
      track.removeEventListener('pointerdown', onPointerDown);
      track.removeEventListener('pointermove', onPointerMove);
      track.removeEventListener('pointerup', onPointerEnd);
      track.removeEventListener('pointercancel', onPointerEnd);
      track.removeEventListener('keydown', onKey);
      prev?.removeEventListener('click', onPrev);
      next?.removeEventListener('click', onNext);
    };
  };

  const paintHead = (v) => {
    title.textContent = `${v.code}${v.name ? ` · ${v.name}` : ''}`;
    const sourceText =
      v.arrivalsSource === 'opensky' || v.departuresSource === 'opensky'
        ? t('Actual movements · OpenSky · last 24h')
        : v.arrivalsSource === 'variflight'
          ? t('Variflight airport board')
          : '';
    subtitle.textContent = [
      sourceText,
      v.nameEn && v.name !== v.nameEn ? v.nameEn : null,
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const paint = (v) => {
    currentView = v;
    paintHead(v);
    body.innerHTML = buildAirportBodyHtml(v, t);
    bindPhotoGallery();
    root.hidden = false;
  };

  const paintLoading = (icao, info, zh) => {
    photoGalleryCleanup?.();
    photoGalleryCleanup = null;
    title.textContent = `${icao}${zh || info?.nameEn ? ` · ${zh || info.nameEn}` : ''}`;
    subtitle.textContent = t('Loading airport board…');
    body.innerHTML = loadingBodyHtml(t);
    root.hidden = false;
  };

  const setExpanded = (value) => {
    expanded = !!value;
    if (expanded) {
      if (!miniOpen) applyMini(true);
      miniPinned = true;
    }
    root.classList.toggle('is-expanded', expanded);
    expand.textContent = expanded ? '▴' : '▾';
    expand.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    expand.setAttribute(
      'aria-label',
      expanded ? t('Collapse airport board') : t('Expand airport board'),
    );
    if (expanded) body.scrollTop = 0;
    viewer?.scene?.requestRender?.();
  };

  const toggleExpanded = () => setExpanded(!expanded);

  /**
   * Variflight board movements for one airport/kind. Returns normalized rows
   * when the source answered, null when it failed — the card keeps the
   * distinction visible instead of turning a failure into “no flights”.
   */
  const fetchBoardFlights = async (icao, kind, signal) => {
    try {
      const out = kind === 'arrival' ? '1' : '0';
      const res = await fetch(
        `/api/variflight/airport-board?code=${encodeURIComponent(icao)}&out=${out}`,
        { signal: withDeadline(signal, 10000) },
      );
      if (!res.ok) return null;
      const payload = await res.json();
      const rows = boardRowsFromPayload(payload);
      if (rows === null) return null;
      return rows.map((row) => normalizeBoardMovement(row, kind));
    } catch {
      return null;
    }
  };

  /** OpenSky 近 24h 实际起降；只在 Variflight 失败时调用。 */
  const fetchHistoryFlights = async (icao, kind, signal) => {
    try {
      const res = await fetch(
        `/api/airport/flights?icao=${encodeURIComponent(icao)}&kind=${kind}&days=1`,
        { signal: withDeadline(signal, 8000) },
      );
      if (!res.ok) return null;
      const payload = await res.json();
      if (payload?.source !== 'opensky' || !Array.isArray(payload.flights)) {
        return null;
      }
      return payload.flights.map((row) => normalizeHistoryMovement(row, kind));
    } catch {
      return null;
    }
  };

  const fetchPhoto = async (icao, name, signal) => {
    try {
      const query = new URLSearchParams({ icao });
      if (name) query.set('name', name);
      const res = await fetch(`/api/airport-image?${query.toString()}`, {
        signal: withDeadline(signal, 9000),
      });
      if (!res.ok) return null;
      const payload = await res.json();
      return payload?.ok === true && payload.src ? payload : null;
    } catch {
      return null;
    }
  };

  const fetchMetar = async (icao, signal) => {
    try {
      const res = await fetch(`/api/metar?icao=${encodeURIComponent(icao)}`, {
        signal: withDeadline(signal, 8000),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };

  /**
   * X-Plane Gateway ground data. This is intentionally fired from the detail
   * card and shared with airportScene, so the gateway's 1–2 MB pack is
   * downloaded once per opened airport, not once per layer.
   */
  const fetchGround = async (icao, signal) => {
    try {
      const res = await fetch(
        `/api/airport/ground?icao=${encodeURIComponent(icao)}`,
        { signal: withDeadline(signal, 22000) },
      );
      if (!res.ok) return null;
      const payload = await res.json();
      return payload?.ok === true ? payload : null;
    } catch {
      return null;
    }
  };

  /**
   * NMS returns a large GeoJSON envelope for hubs (KDFW ~1 MB), so this stays
   * off the airport card's initial paint and splices in when it settles. The
   * 20 s client budget leaves room for the server's 10 s token + 15 s data
   * deadlines without turning a slow upstream into a false “unavailable”.
   */
  const fetchNotams = async (icao, signal) => {
    try {
      const res = await fetch(
        `/api/airport/notam?icao=${encodeURIComponent(icao)}`,
        { signal: withDeadline(signal, 20000) },
      );
      if (!res.ok) return notamViewFromPayload({ ok: false });
      return notamViewFromPayload(await res.json());
    } catch {
      return notamViewFromPayload({ ok: false });
    }
  };

  const load = async (code) => {
    const icao = String(code || '')
      .trim()
      .toUpperCase();
    if (!/^[A-Z0-9]{3,4}$/.test(icao)) return false;
    const loadId = ++loadSeq;
    const loadSignal = beginLoad();
    if (current !== icao) resetMini();
    current = icao;
    await loadAirport(icao);
    if (loadId !== loadSeq) return false;
    const info = airportOpenInfo(icao) || findOpenAirport(icao);
    const zh = airportNameZh?.(icao) || null;
    // Share one Gateway request with the scene layer.
    const groundPromise = fetchGround(icao, loadSignal);
    const notamPromise = fetchNotams(icao, loadSignal);
    paintLoading(icao, info, zh);

    // 镜头先落到机场，数据继续后台加载；机场场景是可选层，失败不影响卡片。
    if (info && Number.isFinite(info.lat) && Number.isFinite(info.lon)) {
      try {
        onAirport?.({
          code: icao,
          name: zh || info.nameEn || icao,
          lat: info.lat,
          lon: info.lon,
          elevFt: info.elevFt,
          runways: info.runways,
          type: info.type,
          groundPromise,
        });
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

    const metarPromise = fetchMetar(icao, loadSignal);
    const photoPromise = info?.nameEn
      ? fetchPhoto(icao, info.nameEn, loadSignal)
      : fetchPhoto(icao, null, loadSignal);
    const boardPromise = Promise.all([
      fetchBoardFlights(icao, 'arrival', loadSignal),
      fetchBoardFlights(icao, 'departure', loadSignal),
    ]);

    const [metar, photo, board] = await Promise.all([
      metarPromise,
      photoPromise,
      boardPromise,
    ]);
    let [arrivals, departures] = board;
    let arrivalsSource = arrivals ? 'variflight' : null;
    let departuresSource = departures ? 'variflight' : null;

    if (!arrivals || !departures) {
      const history = await Promise.all([
        arrivals
          ? Promise.resolve(arrivals)
          : fetchHistoryFlights(icao, 'arrival', loadSignal),
        departures
          ? Promise.resolve(departures)
          : fetchHistoryFlights(icao, 'departure', loadSignal),
      ]);
      if (!arrivals && history[0]) {
        arrivals = history[0];
        arrivalsSource = 'opensky';
      }
      if (!departures && history[1]) {
        departures = history[1];
        departuresSource = 'opensky';
      }
    }

    if (current !== icao || loadId !== loadSeq) return true;
    const buildView = (ground) =>
      buildAirportView(icao, {
        info,
        zhName: zh,
        metar,
        nearby,
        arrivals,
        departures,
        arrivalsSource,
        departuresSource,
        photo,
        photos: photo?.photos,
        ground,
        updatedAt: new Intl.DateTimeFormat('en-GB', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date()),
      });
    paint(buildView(null));

    // Ground is optional and can take 20 s on a cold Gateway fetch. Paint the
    // card first, then splice the ground row in when it arrives.
    void groundPromise.then((ground) => {
      if (current !== icao || loadId !== loadSeq || !ground) return;
      const normalized = normalizeAirportGround(ground);
      if (!normalized) return;
      const rowHtml = buildAirportGroundRowHtml(normalized, t);
      const existing = body.querySelector('[data-ground-row]');
      if (existing) {
        existing.outerHTML = rowHtml;
      } else {
        const runwayRow = [...body.querySelectorAll('.ad-row')].find(
          (row) => row.querySelector('i')?.textContent === t('Runways'),
        );
        runwayRow?.insertAdjacentHTML('afterend', rowHtml);
      }
      if (currentView) currentView.ground = normalized;
    });

    // NOTAM is the slowest piece on a large hub. Keep the first paint usable,
    // then replace the loading section with the settled view.
    void notamPromise.then((notamView) => {
      if (current !== icao || loadId !== loadSeq || !currentView) return;
      Object.assign(currentView, notamView);
      const section = body.querySelector('[data-notam-section]');
      if (section) section.outerHTML = buildNotamSectionHtml(currentView, t);
    });
    return true;
  };

  const onClose = () => {
    root.hidden = true;
    loadAbort?.abort();
    loadAbort = null;
    current = null;
    currentView = null;
    loadSeq += 1;
    photoGalleryCleanup?.();
    photoGalleryCleanup = null;
    setExpanded(false);
    resetMini();
    try {
      onSceneClear?.();
    } catch {
      /* scene layer is optional */
    }
  };
  const onRefresh = () => {
    if (current) void load(current);
  };
  close.addEventListener('click', onClose);
  refresh.addEventListener('click', onRefresh);
  expand.addEventListener('click', toggleExpanded);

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
      refresh.setAttribute('aria-label', t('Refresh'));
      expand.setAttribute(
        'aria-label',
        expanded ? t('Collapse airport board') : t('Expand airport board'),
      );
      if (currentView) paint(currentView);
      else if (current) void load(current);
    },
    setExpanded,
    get expanded() {
      return expanded;
    },
    dispose() {
      loadSeq += 1;
      loadAbort?.abort();
      loadAbort = null;
      photoGalleryCleanup?.();
      photoGalleryCleanup = null;
      close.removeEventListener('click', onClose);
      refresh.removeEventListener('click', onRefresh);
      expand.removeEventListener('click', toggleExpanded);
      head.removeEventListener('click', onMiniClick);
      titleWrap.removeEventListener('keydown', onMiniKey);
      root.removeEventListener('pointerenter', onMiniEnter);
      root.removeEventListener('pointerleave', onMiniLeave);
      clearMiniTimer();
      root.remove();
      try {
        onSceneClear?.();
      } catch {
        /* scene layer is optional */
      }
    },
  };
}

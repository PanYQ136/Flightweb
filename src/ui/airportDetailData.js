/**
 * 机场详情卡纯数据层：把上游响应归一成卡片视图模型，不发请求、不碰 DOM。
 * 入口 `airportDetail.js` 保留原导出以兼容既有单测。
 */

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

export const NEARBY_RADIUS_M = 100_000;
export const NEARBY_LIMIT = 20;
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

/** 两位十进制补零（UTC 时间与 NOTAM 格式化共用）。 */
export function pad2(value) {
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

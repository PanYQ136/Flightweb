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
 * 本文件只保留控制器与生命周期；纯数据归一在 `airportDetailData.js`，
 * HTML 模板在 `airportDetailHtml.js`，照片画廊在 `airportPhotoGallery.js`。
 * 独立容器 #airport-detail；不碰 #map-controls（3 键）与 #command-dock（3 按钮）。
 */
import * as Cesium from 'cesium';
import {
  findOpenAirport,
  airportOpenInfo,
  loadAirport,
} from '../data/generated/airportsOpenAccessor.js';
import { airportNameZh } from '../domain/airportNamesZh.js';
import {
  boardRowsFromPayload,
  buildAirportView,
  NEARBY_LIMIT,
  NEARBY_RADIUS_M,
  normalizeAirportGround,
  normalizeBoardMovement,
  normalizeHistoryMovement,
  notamViewFromPayload,
  withDeadline,
} from './airportDetailData.js';
import {
  buildAirportBodyHtml,
  buildAirportGroundRowHtml,
  buildAirportLoadingHtml,
  buildNotamSectionHtml,
} from './airportDetailHtml.js';
import { bindAirportPhotoGallery } from './airportPhotoGallery.js';

export {
  boardRowsFromPayload,
  buildAirportView,
  formatUtcHhmm,
  normalizeAirportGround,
  normalizeBoardMovement,
  normalizeHistoryMovement,
  notamViewFromPayload,
  withDeadline,
} from './airportDetailData.js';
export {
  buildAirportBodyHtml,
  buildAirportGroundRowHtml,
  buildNotamSectionHtml,
  formatNotamTime,
} from './airportDetailHtml.js';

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
    photoGalleryCleanup?.();
    photoGalleryCleanup = bindAirportPhotoGallery(body);
    root.hidden = false;
  };

  const paintLoading = (icao, info, zh) => {
    photoGalleryCleanup?.();
    photoGalleryCleanup = null;
    title.textContent = `${icao}${zh || info?.nameEn ? ` · ${zh || info.nameEn}` : ''}`;
    subtitle.textContent = t('Loading airport board…');
    body.innerHTML = buildAirportLoadingHtml(t);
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

import { t, onLocaleChange, getLocale } from '../i18n/index.js';
import {
  ASYNC_FIELDS,
  DETAIL_CARD_HTML,
  LIGHTBOX_HTML,
} from './flightDetailCardContent.js';
import {
  DETAIL_PLACEHOLDER,
  flightDetailModel,
  loadAirportLibrary,
} from '../data/flightDetailModel.js';
import { trackProfileSeries } from '../data/trackProfile.js';
import { createFlightHistory } from './flightDetailHistory.js';
import {
  formatClock,
  historyEntry as buildHistoryEntry,
} from './flightDetailFormatters.js';
import { createWeatherFetchers } from './flightDetailWeather.js';
import { createFlightDetailCardLightbox } from './flightDetailCardLightbox.js';
import { createFlightDetailCardSheet } from './flightDetailCardSheet.js';
import { createFlightDetailCardPaint } from './flightDetailCardPaint.js';
import { formatPredecessorFlight } from './flightRotationFormat.js';

// Variflight's server-side default date is Asia/Shanghai. Keep the browser
// lookup on the same calendar day instead of the device's local timezone.
const BEIJING_DATE_KEY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function beijingDateKey(now = new Date()) {
  const parts = BEIJING_DATE_KEY.formatToParts(now);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

/**
 * R5/R8：选中分层详情卡（DOM，fixed 右下；不占状态栏 layout 断言；非常驻侧栏）。
 * 第一层 = 动态飞行数据（高度/速度/垂直速率/航向，coast 灰化 + STALE）；
 * 展开层 = 全口径字段（呼号/航班号/航司+logo/icao24/注册号/机型全称/机龄、航段
 * IATA+ICAO+中文名+计划/实际/预计、实时经纬度/高度 m+ft/地速 km/h/垂直速率/航向/
 * squawk/更新时间/数据源/新鲜度）+ 高度/速度剖面迷你曲线（复用已缓存航迹，折叠零请求）。
 * 照片：Planespotters 主源、Airport-Data 注册号核验兜底 —— 选中机 hex 变化时经
 * 同源 /api/photo-meta（服务端带合规 UA 只转发 JSON）取接口返回的展示图 URL
 * 赋给 img.src；Planespotters 直连官方图床，Airport-Data 走同源流式代理（防盗链）。
 * 一张加载失败（error / 1×1）顺延下一张，全部失败或无图走 CSS 斜纹占位，零本地落盘。
 * 展示与使用方式（64×44 图框、换机刷新、error 回退）不变。更新只由 app 的
 * pump/awareness/moveEnd 驱动 —— 零定时器。
 */
export function createFlightDetailCard({
  doc = globalThis.document,
  getProfileSeries = null,
  onFocus = null,
  onAirport = null,
  onReplay = null,
  onSelect = null,
} = {}) {
  if (!doc?.createElement)
    return {
      update() {},
      setOnClose() {},
      dispose() {},
      get expanded() {
        return false;
      },
      get visible() {
        return false;
      },
    };
  const root = doc.createElement('aside');
  root.id = 'flight-detail';
  root.hidden = true;
  // 非模态浮层：用 region 而不是 dialog，避免声明了 dialog 却不做焦点陷阱。
  root.setAttribute('role', 'region');
  root.innerHTML = DETAIL_CARD_HTML;

  doc.body.appendChild(root);
  const lightbox = doc.createElement('div');
  lightbox.id = 'fd-lightbox';
  lightbox.className = 'fd-lightbox';
  lightbox.hidden = true;
  lightbox.setAttribute('role', 'dialog');
  lightbox.setAttribute('aria-modal', 'true');
  lightbox.innerHTML = LIGHTBOX_HTML;
  doc.body.appendChild(lightbox);
  const $ = (sel) => root.querySelector(sel);
  const photo = $('.fd-photo');
  const photoLarge = $('.fd-photo-large');
  const photoCredit = $('.fd-photo-credit');
  const photoCountMini = $('.fd-photo-count-mini');
  const photoTools = $('.fd-photo-tools');
  const photoCountHero = $('.fd-photo-count-hero');
  const photoPrev = $('.fd-photo-prev');
  const photoNext = $('.fd-photo-next');
  const logo = $('.fd-logo');
  const logoBadge = $('.fd-logo-badge');
  let expanded = false;
  let last = null;
  // 最近一次 update() 的原始描述符：机场库到货后用它重算模型（永远取最新
  // 的一次选中，不会被过期的 await 结果覆盖）。
  let lastDetail = null;
  // 详情卡展开时才按 icao24 取 OpenSky 航迹；同一架缓存，切换回来不重发。
  // 只作用于剖面，不影响地图主航迹/回放的历史库。
  const profileCache = new Map();
  let profileKey = null;
  let profileState = 'idle'; // idle | loading | done | empty | failed
  let profileSeq = 0;
  // OpenSky historical flights (night-batched, up to yesterday). Fetched only
  // when the user opens the block, not on every aircraft selection.
  const flightLogCache = new Map();
  let flightLogKey = null;
  let flightLogState = 'idle'; // idle | loading | done | empty | failed
  let flightLogSeq = 0;
  // Variflight rotation chain and cabin profile are lazy per selected aircraft,
  // requested only when the matching details block opens.
  const variflight = {
    ops: { cache: new Map(), key: null, query: null, state: 'idle', seq: 0 },
    cabin: {
      cache: new Map(),
      key: null,
      query: null,
      state: 'idle',
      seq: 0,
    },
  };
  // adsb.fi 单机元数据补全：只在 core 字段缺失时补，不覆盖已有 adsbdb 值。
  const metaCache = new Map();
  let metaKey = null;
  // 机场库按分片懒加载：记录当前起降机场代码集合，换机时只补新分片。
  let airportsRequested = false;
  let airportsKey = '';
  // R6：机场库是独立 chunk，加载有真实等待与失败——不能默默停在
  // 「源未提供」，否则用户永远不知道是没数据还是没加载上。
  let airportsState = 'idle'; // idle | loading | done | failed
  // A failed logo URL is remembered per-airline so switching back does not
  // retry a 404 every paint. Missing/unknown airline falls back to its ICAO
  // code instead of leaving an empty gap.
  let logoFailedUrl = null;
  let onClose = () => {};
  // R12：机场天气 additive —— 按出发 ICAO 缓存，选中新航班才请求；
  // 失败只置 unavailable，绝不抛异常/产生 404（不污染 detail 门禁）。
  let weatherKey = null;
  let weather = null;
  let forecast = null;
  let destWeatherKey = null;
  let destWeather = null;
  let destTaf = null;
  // 首次拿到某机场 TAF 时自动展开原文；用户手动收起后同一机场不再强行打开。
  let tafAutoIcao = null;
  let destForecast = null;
  let destForecastKey = null;
  // 已发起过当前天气请求的机场 ICAO：机场库到货补发时用它避免重复请求。
  let forecastKey = null;
  // R6：点过「重试」到下一次描述符刷新之间，强制该机显示 Loading——
  // 否则点击后要等下一帧数据才变色，看起来像没反应。
  let retryPendingIcao = null;
  let groupFlightId = null;
  // 3A：骨架只给异步字段，且「展开后仍等待超过 300ms」才出现。
  // 出现前先把行高钉住，数据到达替换文本时不位移；一次性定时器，dispose 清掉。
  let skeletonOn = false;
  let skeletonTimer = 0;
  let skeletonIcao = null;

  // 收藏/分享历史只落本机，不上传；损坏的 JSON 一律当空记录，不让卡片崩。
  const safeStorage = () => {
    try {
      return globalThis.localStorage || null;
    } catch {
      return null;
    }
  };
  const flightHistory = createFlightHistory(safeStorage);
  const readHistory = flightHistory.read;
  const writeHistory = flightHistory.write;
  const rememberShare = flightHistory.rememberShare;
  const isFavorite = flightHistory.isFavorite;
  const rememberFavorite = flightHistory.rememberFavorite;
  const fmtClock = (ms) => formatClock(ms, getLocale(), DETAIL_PLACEHOLDER);

  function rememberProfile(icao, rows) {
    profileCache.delete(icao);
    profileCache.set(icao, rows);
    while (profileCache.size > 12)
      profileCache.delete(profileCache.keys().next().value);
  }

  /**
   * 展开详情卡时按需取 OpenSky `/tracks/all`；服务端已有 60s 缓存与限流。
   * 只补剖面，地图主航迹仍由 tracking/historyTrack 自己维护。
   */
  function ensureProfile(icao) {
    if (!icao || profileKey === icao) return;
    profileKey = icao;
    if (profileCache.has(icao)) {
      profileState = 'done';
      return;
    }
    profileState = 'loading';
    const seq = ++profileSeq;
    fetch(`/api/flights/track?icao24=${encodeURIComponent(icao)}`, {
      signal: AbortSignal.timeout(8000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (seq !== profileSeq) return;
        const rows = payload ? trackProfileSeries(payload) : [];
        if (rows.length >= 2) {
          rememberProfile(icao, rows);
          profileState = 'done';
        } else {
          profileState = 'empty';
        }
        if (last?.icao24 === icao && !root.hidden) paint();
      })
      .catch(() => {
        if (seq !== profileSeq) return;
        profileState = 'failed';
        if (last?.icao24 === icao && !root.hidden) paint();
      });
  }

  /** adsb.fi/HexDB 单机元数据只补空字段，绝不覆盖 adsbdb 已给的注册号/机型。 */
  function withLocalMeta(detail) {
    if (!detail || detail.sourceMode === 'demo') return detail;
    const meta = metaCache.get(detail.icao24);
    if (!meta) return detail;
    const patch = {};
    if (!detail.registration && meta.registration)
      patch.registration = meta.registration;
    if (!detail.typeCode && meta.typeCode) patch.typeCode = meta.typeCode;
    if (!detail.typeName && meta.typeName) patch.typeName = meta.typeName;
    if (detail.ageYears == null && Number.isFinite(meta.ageYears)) {
      patch.ageYears = meta.ageYears;
      patch.ageApproximate = true;
    } else if (detail.ageYears == null && Number.isFinite(meta.year)) {
      const age = new Date().getFullYear() - meta.year;
      if (age >= 0 && age < 100) {
        patch.ageYears = age;
        patch.ageApproximate = true;
      }
    }
    return Object.keys(patch).length ? { ...detail, ...patch } : detail;
  }

  function ensureMeta(icao) {
    if (!icao || metaKey === icao) return;
    // 演示机队的合成 hex 会撞真实飞机（a1e015 在 adsbdb 是 Diamond DA 40），
    // 详情卡不得用外部元数据覆盖演示机型/注册号，也不为此消耗上游额度。
    if (lastDetail?.sourceMode === 'demo') return;
    metaKey = icao;
    if (metaCache.has(icao)) return;
    // 一条链：adsbdb → HexDB → adsb.fi。服务端负责主备切换，前端不再单独
    // 打 /api/adsbfi/hex，避免同一架飞机两次请求、两套字段口径。
    fetch(`/api/adsbdb/type/${encodeURIComponent(icao)}`, {
      signal: AbortSignal.timeout(8000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (!payload?.found) return;
        metaCache.set(icao, {
          registration: payload.registration,
          typeCode: payload.typeCode,
          typeName: payload.typeName,
          ageYears: payload.ageYears,
          year: payload.year,
          source: payload.source,
        });
        while (metaCache.size > 40)
          metaCache.delete(metaCache.keys().next().value);
        if (lastDetail?.icao24 === icao) {
          last = flightDetailModel(withLocalMeta(lastDetail));
          if (!root.hidden) paint();
        }
      })
      .catch(() => {
        /* 元数据是加分项；失败保持原字段的“源未提供”。 */
      });
  }

  function rememberFlightLog(icao, flights) {
    flightLogCache.delete(icao);
    flightLogCache.set(icao, flights);
    while (flightLogCache.size > 40)
      flightLogCache.delete(flightLogCache.keys().next().value);
  }

  /**
   * OpenSky `/flights/aircraft` is night-batched and only covers complete days,
   * so this is explicitly “yesterday”, not a live movement log. Fetch lazily
   * when the block is opened; cache per airframe for the card's lifetime.
   */
  function ensureFlightLog(icao) {
    if (!icao || flightLogKey === icao) return;
    flightLogKey = icao;
    if (flightLogCache.has(icao)) {
      flightLogState = 'done';
      return;
    }
    flightLogState = 'loading';
    const seq = ++flightLogSeq;
    fetch(`/api/flights/history?icao24=${encodeURIComponent(icao)}&days=1`, {
      signal: AbortSignal.timeout(10000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (seq !== flightLogSeq) return;
        const flights = Array.isArray(payload?.flights) ? payload.flights : [];
        if (flights.length) {
          rememberFlightLog(icao, flights);
          flightLogState = 'done';
        } else {
          flightLogState = 'empty';
        }
        if (last?.icao24 === icao && !root.hidden) paint();
      })
      .catch(() => {
        if (seq !== flightLogSeq) return;
        flightLogState = 'failed';
        if (last?.icao24 === icao && !root.hidden) paint();
      });
  }

  function paintFlightLog(m) {
    const block = $('.fd-block-flightlog');
    if (!block) return;
    const stateEl = $('.fd-flightlog-state');
    const list = $('.fd-flightlog-list');
    if (!stateEl || !list) return;
    if (expanded && block.open && m?.icao24) ensureFlightLog(m.icao24);
    const state = flightLogKey === m?.icao24 ? flightLogState : 'idle';
    const flights = flightLogCache.get(m?.icao24) || [];
    block.dataset.state = state;
    list.replaceChildren();
    stateEl.hidden = state === 'done' && flights.length > 0;
    if (state === 'loading') {
      stateEl.textContent = t('Loading historical flights…');
      return;
    }
    if (state === 'failed') {
      stateEl.textContent = t('History source unavailable');
      return;
    }
    if (state === 'empty') {
      stateEl.textContent = t('No historical flights for yesterday');
      return;
    }
    stateEl.textContent = '';
    if (state !== 'done') return;
    for (const flight of flights.slice(0, 6)) {
      const li = doc.createElement('li');
      const callsign = doc.createElement('b');
      callsign.textContent = flight.callsign || flight.icao24 || '—';
      const route = doc.createElement('span');
      route.textContent = `${flight.estDepartureAirport || '—'} → ${flight.estArrivalAirport || '—'}`;
      const time = doc.createElement('span');
      time.className = 'fd-flightlog-time';
      const first = Number(flight.firstSeen);
      const lastSeen = Number(flight.lastSeen);
      time.textContent =
        Number.isFinite(first) && Number.isFinite(lastSeen)
          ? `${fmtClock(first * 1000)}–${fmtClock(lastSeen * 1000)}`
          : '—';
      li.append(callsign, route, time);
      list.appendChild(li);
    }
  }

  function flightLookupParams(m) {
    const code = (end) => end?.iata || end?.icao || end?.code || '';
    const date = beijingDateKey();
    const params = new URLSearchParams();
    if (m?.icao24) params.set('icao24', m.icao24);
    params.set('callsign', m?.callsign || '');
    params.set('dep', code(m?.originDetail));
    params.set('arr', code(m?.destinationDetail));
    params.set('date', date);
    return params;
  }

  function ensureVariflight(kind, m) {
    const block = variflight[kind];
    if (!m?.icao24) return;
    // Route enrichment can add callsign/dep/arr after the panel opened. Key by
    // the actual query so a later, more complete lookup is not skipped.
    const query = flightLookupParams(m).toString();
    const cacheKey = `${m.icao24}:${query}`;
    if (block.key === m.icao24 && block.query === query) return;
    // Commit the new key before the cache-hit return so paint() sees the same
    // query as the cached entry instead of falling back to an idle state.
    block.key = m.icao24;
    block.query = query;
    // Any query switch invalidates the previous in-flight lookup; otherwise a
    // late failure from the old query can overwrite the cached new state.
    const seq = ++block.seq;
    if (block.cache.has(cacheKey)) {
      // Map preserves insertion order: re-insert the hit so the 20-entry cap
      // evicts the least-recently used query, not the hottest one.
      const hit = block.cache.get(cacheKey);
      block.cache.delete(cacheKey);
      block.cache.set(cacheKey, hit);
      block.state = 'done';
      return;
    }
    block.state = 'loading';
    fetch(`/api/variflight/${kind}?${flightLookupParams(m)}`, {
      signal: AbortSignal.timeout(kind === 'ops' ? 6000 : 5000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        if (seq !== block.seq) return;
        if (payload?.ok && payload.data) {
          block.cache.delete(cacheKey);
          block.cache.set(cacheKey, payload.data);
          while (block.cache.size > 20)
            block.cache.delete(block.cache.keys().next().value);
          block.state = 'done';
        } else if (payload?.ok === false || payload === null) {
          // Server degradation is HTTP 200 + {ok:false,degraded:true}. It is
          // a failed request, not proof that the source has no data.
          block.state = 'failed';
        } else {
          block.state = 'empty';
        }
        if (last?.icao24 === m.icao24 && !root.hidden) paint();
      })
      .catch(() => {
        if (seq !== block.seq) return;
        block.state = 'failed';
        if (last?.icao24 === m.icao24 && !root.hidden) paint();
      });
  }

  function paintRotation(m) {
    const block = $('.fd-block-variflight-ops');
    if (!block) return;
    const stateEl = $('.fd-block-variflight-ops .fd-flightlog-state');
    const list = $('.fd-block-variflight-ops .fd-flightlog-list');
    if (!stateEl || !list) return;
    if (expanded && block.open && m?.icao24) ensureVariflight('ops', m);
    const query = m?.icao24 ? flightLookupParams(m).toString() : '';
    const state =
      variflight.ops.key === m?.icao24 && variflight.ops.query === query
        ? variflight.ops.state
        : 'idle';
    const data = m?.icao24
      ? variflight.ops.cache.get(`${m.icao24}:${query}`) || null
      : null;
    list.replaceChildren();
    stateEl.hidden = state === 'done' && data;
    if (state === 'loading') {
      stateEl.textContent = t('Loading…');
      return;
    }
    if (state === 'failed') {
      stateEl.textContent = t('History source unavailable');
      return;
    }
    if (state === 'empty' || !data) {
      stateEl.textContent = t('Source not provided');
      return;
    }
    const rows = [
      [t('Aircraft number'), data.aircraftNumber || '—'],
      [t('Predecessor impact'), data.impact || '—'],
    ];
    for (const [label, value] of rows) {
      const li = doc.createElement('li');
      const labelEl = doc.createElement('b');
      labelEl.textContent = label;
      const valueEl = doc.createElement('span');
      valueEl.textContent = String(value);
      li.append(labelEl, valueEl);
      list.appendChild(li);
    }
    for (const flight of data.predecessorFlights || []) {
      const label = formatPredecessorFlight(flight);
      if (!label) continue;
      const li = doc.createElement('li');
      li.textContent = label;
      list.appendChild(li);
    }
  }

  function paintCabin(m) {
    const block = $('.fd-block-variflight-cabin');
    if (!block) return;
    if (expanded && block.open && m?.icao24) ensureVariflight('cabin', m);
    const query = m?.icao24 ? flightLookupParams(m).toString() : '';
    const state =
      variflight.cabin.key === m?.icao24 && variflight.cabin.query === query
        ? variflight.cabin.state
        : 'idle';
    const data = m?.icao24
      ? variflight.cabin.cache.get(`${m.icao24}:${query}`) || null
      : null;
    const stateEl = $('.fd-block-variflight-cabin .fd-flightlog-state');
    if (stateEl) {
      if (state === 'loading') {
        stateEl.hidden = false;
        stateEl.textContent = t('Loading…');
      } else if (state === 'failed') {
        stateEl.hidden = false;
        stateEl.textContent = t('Source unavailable');
      } else if (state === 'empty' || (state === 'done' && !data)) {
        stateEl.hidden = false;
        stateEl.textContent = t('Source not provided');
      } else {
        stateEl.hidden = true;
        stateEl.textContent = '';
      }
    }
    const seat = data?.seatInfo;
    const seatText =
      seat && typeof seat === 'object'
        ? Object.entries(seat)
            .map(([key, value]) => `${key}: ${String(value)}`)
            .join(' · ')
        : seat == null
          ? '—'
          : String(seat);
    const cells = {
      cabinType: data?.aircraftType,
      cabinAge: data?.aircraftAge,
      cabinComfort: data?.comfortScore,
      cabinWifi: data?.wifi,
      cabinMeal: data?.meal,
      cabinSeats: seatText,
    };
    for (const [field, value] of Object.entries(cells)) {
      const cell = $(`[data-f="${field}"]`);
      if (cell) cell.textContent = value == null ? '—' : String(value);
    }
  }

  function paintProfile() {
    const box = $('.fd-profile');
    const localSeries =
      expanded && last && typeof getProfileSeries === 'function'
        ? getProfileSeries(last.icao24)
        : null;
    const hasLocal = Array.isArray(localSeries) && localSeries.length >= 2;
    if (expanded && last && !hasLocal) ensureProfile(last.icao24);
    const series = hasLocal
      ? localSeries
      : expanded && last
        ? profileCache.get(last.icao24) || null
        : null;
    const state = last && profileKey === last.icao24 ? profileState : 'idle';
    box.hidden = !expanded;
    const note = $('.fd-profile-note');
    const axis = $('.fd-spark-axis');
    const legend = $('.fd-spark-legend');
    if (!series || series.length < 2) {
      $('.fd-spark-alt').setAttribute('points', '');
      $('.fd-spark-spd').setAttribute('points', '');
      $('.fd-spark-start').textContent = '';
      $('.fd-spark-end').textContent = '';
      axis.hidden = true;
      legend.hidden = true;
      note.textContent =
        state === 'loading'
          ? t('Loading track…')
          : state === 'failed'
            ? t('Track source unavailable')
            : state === 'empty'
              ? t('No track history for this aircraft')
              : t('Load track to see altitude and speed');
      return;
    }
    axis.hidden = false;
    legend.hidden = false;
    $('.fd-spark-start').textContent = fmtClock(series[0].tMs);
    $('.fd-spark-end').textContent = fmtClock(series[series.length - 1].tMs);
    $('.fd-legend-alt').textContent = t('Altitude');
    $('.fd-legend-spd').textContent = t('Speed');
    const line = (key) => {
      const vals = series.map((p) => p[key]).filter((v) => Number.isFinite(v));
      if (vals.length < 2) return '';
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      const span = max - min || 1;
      return series
        .map((p, i) => {
          const v = p[key];
          if (!Number.isFinite(v)) return null;
          const x = (i / (series.length - 1)) * 120;
          const y = 38 - ((v - min) / span) * 34;
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .filter(Boolean)
        .join(' ');
    };
    $('.fd-spark-alt').setAttribute('points', line('altM'));
    $('.fd-spark-spd').setAttribute('points', line('speedKmh'));
    note.textContent = hasLocal
      ? t('Speed derived from track')
      : t('OpenSky track · speed derived from positions');
  }

  const lightboxCtl = createFlightDetailCardLightbox({
    doc,
    lightbox,
    photo,
    photoLarge,
    photoCredit,
    photoCountMini,
    photoTools,
    photoCountHero,
    photoPrev,
    photoNext,
    photoOpen: $('.fd-photo-open'),
    t,
  });

  /** 3A：把异步字段的当前高度写成 min-height（只写一次，换机时清）。 */
  const lockRowHeights = () => {
    for (const field of ASYNC_FIELDS) {
      const cell = $(`[data-f="${field}"]`);
      if (!cell || cell.style.minHeight) continue;
      const h = Math.round(cell.getBoundingClientRect().height);
      if (h > 0) cell.style.minHeight = `${h}px`;
    }
  };
  const clearRowHeights = () => {
    for (const field of ASYNC_FIELDS) {
      const cell = $(`[data-f="${field}"]`);
      if (cell) cell.style.minHeight = '';
    }
  };
  const armSkeleton = () => {
    disarmSkeleton();
    skeletonIcao = last?.icao24 || null;
    skeletonTimer = setTimeout(() => {
      skeletonTimer = 0;
      if (!expanded || !last || last.icao24 !== skeletonIcao) return;
      skeletonOn = true;
      paint();
    }, 300);
  };
  const disarmSkeleton = () => {
    if (skeletonTimer) clearTimeout(skeletonTimer);
    skeletonTimer = 0;
    skeletonOn = false;
  };

  /**
   * R12/R13：机场实况与预报请求已抽到 flightDetailWeather.js；这里只注入
   * 当前缓存键与状态 setter，保证换机后旧响应被丢弃。
   */
  const {
    fetchMetar,
    fetchForecast,
    fetchDestMetar,
    fetchTaf,
    fetchDestForecast,
  } = createWeatherFetchers({
    getWeatherKey: () => weatherKey,
    setWeather: (value) => {
      weather = value;
    },
    getForecastKey: () => forecastKey,
    setForecastKey: (value) => {
      forecastKey = value;
    },
    setForecast: (value) => {
      forecast = value;
    },
    getDestWeatherKey: () => destWeatherKey,
    setDestWeather: (value) => {
      destWeather = value;
    },
    setDestTaf: (value) => {
      destTaf = value;
    },
    getDestForecastKey: () => destForecastKey,
    setDestForecastKey: (value) => {
      destForecastKey = value;
    },
    setDestForecast: (value) => {
      destForecast = value;
    },
    isHidden: () => root.hidden,
    repaint: () => paint(),
  });

  /**
   * 机场库按起降机场代码懒加载：只拉 IATA/ICAO 首字母分片，不下载 5 MB
   * 全量包。详情卡先用占位符正常渲染（不因 await 卡住整张卡），所需分片
   * 到货后重算模型并重绘，英文名/坐标/频率随后补齐。
   */
  const ensureAirports = () => {
    if (!last) return;
    const codes = [];
    for (const end of [last.originDetail, last.destinationDetail]) {
      if (!end) continue;
      for (const code of [end.iata, end.icao, end.code]) {
        if (code) codes.push(code);
      }
    }
    const key = codes.join('|');
    if (!key || (airportsRequested && key === airportsKey)) return;
    airportsKey = key;
    airportsRequested = true;
    airportsState = 'loading';
    loadAirportLibrary(codes)
      .then(() => {
        airportsState = 'done';
        if (!lastDetail) return;
        last = flightDetailModel(withLocalMeta(lastDetail));
        fetchForecast(last.originDetail?.icao, last.originDetail?.open);
        fetchDestForecast(
          last.destinationDetail?.icao,
          last.destinationDetail?.open,
        );
        if (!root.hidden) paint();
      })
      .catch(() => {
        // R6：chunk 加载失败（离线 / 部署错配）要能看见、能重试。
        airportsState = 'failed';
        if (!root.hidden) paint();
      });
  };
  const retryAirports = () => {
    airportsRequested = false;
    airportsKey = '';
    airportsState = 'idle';
    ensureAirports();
    if (!root.hidden) paint();
  };

  const paintCtl = createFlightDetailCardPaint({
    doc,
    root,
    $,
    photo,
    photoLarge,
    logo,
    logoBadge,
    lightbox: lightboxCtl,
    isFavorite,
    rememberShare,
    readHistory,
    onFocus,
    onAirport,
    onReplay,
    onSelect,
    getStorage: safeStorage,
    get last() {
      return last;
    },
    get expanded() {
      return expanded;
    },
    get skeletonOn() {
      return skeletonOn;
    },
    get logoFailedUrl() {
      return logoFailedUrl;
    },
    get retryPendingIcao() {
      return retryPendingIcao;
    },
    set retryPendingIcao(value) {
      retryPendingIcao = value;
    },
    get weather() {
      return weather;
    },
    set weather(value) {
      weather = value;
    },
    get weatherKey() {
      return weatherKey;
    },
    set weatherKey(value) {
      weatherKey = value;
    },
    get forecast() {
      return forecast;
    },
    set forecast(value) {
      forecast = value;
    },
    get forecastKey() {
      return forecastKey;
    },
    set forecastKey(value) {
      forecastKey = value;
    },
    get destWeather() {
      return destWeather;
    },
    set destWeather(value) {
      destWeather = value;
    },
    get destWeatherKey() {
      return destWeatherKey;
    },
    set destWeatherKey(value) {
      destWeatherKey = value;
    },
    get destTaf() {
      return destTaf;
    },
    set destTaf(value) {
      destTaf = value;
    },
    get destForecast() {
      return destForecast;
    },
    set destForecast(value) {
      destForecast = value;
    },
    get destForecastKey() {
      return destForecastKey;
    },
    set destForecastKey(value) {
      destForecastKey = value;
    },
    get tafAutoIcao() {
      return tafAutoIcao;
    },
    set tafAutoIcao(value) {
      tafAutoIcao = value;
    },
    get airportsState() {
      return airportsState;
    },
    get photoRequestSeq() {
      return lightboxCtl.requestSeq;
    },
    fetchMetar,
    fetchForecast,
    fetchDestMetar,
    fetchDestForecast,
    fetchTaf,
    retryAirports,
    paintFlightLog,
    paintRotation,
    paintCabin,
    paintProfile,
  });
  const paint = paintCtl.paint;
  paintCtl.bindGroups();

  $('.fd-block-flightlog')?.addEventListener('toggle', () => {
    if (!last) return;
    const block = $('.fd-block-flightlog');
    if (block.open) {
      ensureFlightLog(last.icao24);
      paintFlightLog(last);
    }
  });
  $('.fd-block-variflight-ops')?.addEventListener('toggle', () => {
    if (!last) return;
    const block = $('.fd-block-variflight-ops');
    if (block.open) {
      ensureVariflight('ops', last);
      paintRotation(last);
    }
  });
  $('.fd-block-variflight-cabin')?.addEventListener('toggle', () => {
    if (!last) return;
    const block = $('.fd-block-variflight-cabin');
    if (block.open) {
      ensureVariflight('cabin', last);
      paintCabin(last);
    }
  });

  $('.fd-toggle').addEventListener('click', () => {
    expanded = !expanded;
    paint();
    if (expanded) {
      lockRowHeights();
      armSkeleton();
    } else {
      disarmSkeleton();
      profileKey = null;
      profileSeq += 1;
    }
  });
  $('.fd-close').addEventListener('click', () => onClose());
  $('.fd-action-focus').addEventListener('click', () => {
    if (last?.icao24) onFocus?.(last.icao24);
  });
  $('.fd-action-airport').addEventListener('click', () => {
    const code =
      last?.destinationDetail?.icao ||
      last?.destinationDetail?.code ||
      last?.originDetail?.icao ||
      last?.originDetail?.code;
    if (code) onAirport?.(code);
  });
  $('.fd-action-share').addEventListener(
    'click',
    () => void paintCtl.copyShareLink(),
  );
  $('.fd-action-replay').addEventListener('click', () => {
    if (last?.icao24) onReplay?.(last.icao24);
  });
  $('.fd-route-from').addEventListener('click', () => {
    const code = $('.fd-route-from').dataset.code;
    if (code) onAirport?.(code);
  });
  $('.fd-route-to').addEventListener('click', () => {
    const code = $('.fd-route-to').dataset.code;
    if (code) onAirport?.(code);
  });
  $('.fd-action-favorite').addEventListener('click', () => {
    if (!last?.icao24) return;
    const on = !isFavorite(last.icao24);
    rememberFavorite(buildHistoryEntry(last), on);
    paint();
    paintCtl.paintHistory();
  });
  $('.fd-action-history').addEventListener('click', () => {
    const box = $('.fd-history');
    box.hidden = !box.hidden;
    $('.fd-action-history').setAttribute('aria-expanded', String(!box.hidden));
    if (!box.hidden) paintCtl.paintHistory();
  });
  $('.fd-history-clear').addEventListener('click', () => {
    writeHistory({ favorites: [], shares: [] });
    paintCtl.paintHistory();
  });

  const stopLocale = onLocaleChange(() => paint());

  const sheet = createFlightDetailCardSheet({
    doc,
    root,
    getStorage: safeStorage,
    storageKey: 'gev:flight-detail-sheet-bottom',
  });

  /* ── 卡片自身折叠：头部小条 ↔ 完整详情（几何时长与 scale 弹簧由
     --gev-panel-duration 和 panelJelly.js 统一）──
     移动端头部已被 pointerdown 拖拽占用且 preventDefault 会吞掉兼容 click，
     所以用 pointerdown/up 自己判“点按 ≈ 位移 < 6px”，鼠标与触屏同一套；
     拖动挪卡片不算点击。按钮/链接（照片、展开、关闭）保持各自动作。 */
  let folded = true;
  let foldPinned = false; // 默认迷你条；点击标题后钉住
  let foldPeek = false; // 悬停临时展开，未钉住
  let foldTimer = 0;
  let foldTap = null;
  root.classList.add('is-folded');

  const OVERLAY_OPEN_EVENT = 'flight-dock-overlay-open';
  const DETAIL_OVERLAY_ID = 'detail';
  const announceDetailOpen = () => {
    doc.dispatchEvent(
      new CustomEvent(OVERLAY_OPEN_EVENT, {
        detail: { id: DETAIL_OVERLAY_ID },
      }),
    );
  };

  const setFolded = (next) => {
    if (folded === next) return;
    folded = next;
    root.classList.toggle('is-folded', folded);
    if (!folded) announceDetailOpen();
    root.dispatchEvent(
      new CustomEvent('flight-detail-fold', {
        detail: { folded },
        bubbles: true,
      }),
    );
  };

  const clearFoldTimer = () => {
    if (foldTimer) {
      clearTimeout(foldTimer);
      foldTimer = 0;
    }
  };

  const onDockOverlayOpen = (event) => {
    const id = event?.detail?.id;
    if (!id || id === DETAIL_OVERLAY_ID || root.hidden || folded) return;
    clearFoldTimer();
    foldPeek = false;
    foldPinned = false;
    setFolded(true);
  };
  doc.addEventListener(OVERLAY_OPEN_EVENT, onDockOverlayOpen);

  const resetFold = () => {
    clearFoldTimer();
    foldPeek = false;
    foldPinned = false;
    setFolded(true);
  };

  const onFoldPointerDown = (event) => {
    if (
      event.button !== 0 ||
      event.target?.closest?.(
        'button, a, input, select, textarea, summary, label',
      )
    )
      return;
    foldTap = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  };

  const onFoldPointerUp = (event) => {
    if (!foldTap || event.pointerId !== foldTap.pointerId) return;
    const moved = Math.hypot(
      event.clientX - foldTap.x,
      event.clientY - foldTap.y,
    );
    foldTap = null;
    if (moved > 6) return;
    clearFoldTimer();
    if (folded) {
      foldPinned = true;
      foldPeek = false;
      setFolded(false);
      return;
    }
    if (!foldPinned) {
      foldPinned = true;
      foldPeek = false;
      return;
    }
    foldPinned = false;
    setFolded(true);
  };

  const onFoldPointerEnter = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    clearFoldTimer();
    if (!folded) return;
    foldPinned = false;
    foldPeek = true;
    setFolded(false);
  };

  const onFoldPointerLeave = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!foldPeek || foldPinned) return;
    clearFoldTimer();
    foldTimer = setTimeout(() => {
      foldTimer = 0;
      if (foldPeek && !foldPinned) {
        foldPeek = false;
        setFolded(true);
      }
    }, 260);
  };

  const foldHead = $('.fd-head');
  foldHead?.addEventListener('pointerdown', onFoldPointerDown);
  root.addEventListener('pointerup', onFoldPointerUp);
  root.addEventListener('pointerenter', onFoldPointerEnter);
  root.addEventListener('pointerleave', onFoldPointerLeave);

  logo.addEventListener('error', () => {
    logoFailedUrl = logo.getAttribute('src');
    logo.hidden = true;
    logoBadge.textContent = last?.airlineIcao || '—';
    logoBadge.hidden = false;
  });

  return {
    /** detail = layer getTrackedDetail() 原始描述符；null 隐藏卡片。 */
    update(detail) {
      lastDetail = detail && detail.icao24 ? detail : null;
      last = lastDetail ? flightDetailModel(withLocalMeta(lastDetail)) : null;
      if (
        last &&
        (!last.registration || !last.typeCode || last.ageYears == null)
      )
        ensureMeta(last.icao24);
      const wasHidden = root.hidden;
      root.hidden = !last;
      if (wasHidden && last) {
        resetFold();
        announceDetailOpen();
      }
      sheet.applyPosition();
      if (retryPendingIcao && retryPendingIcao !== last?.icao24)
        retryPendingIcao = null;
      if (skeletonIcao && skeletonIcao !== last?.icao24) {
        disarmSkeleton();
        clearRowHeights();
      }
      if (!last) {
        weatherKey = null;
        weather = null;
        forecast = null;
        forecastKey = null;
        destWeatherKey = null;
        destWeather = null;
        destTaf = null;
        destForecast = null;
        destForecastKey = null;
        groupFlightId = null;
        return;
      }
      if (groupFlightId !== last.icao24) {
        groupFlightId = last.icao24;
        paintCtl.applyGroupPolicy(last);
        lightboxCtl.close();
        $('.fd-history').hidden = true;
      }
      const icao = last.originDetail?.icao;
      if (icao && icao !== weatherKey) {
        weatherKey = icao;
        weather = null;
        forecast = null;
        forecastKey = null;
        fetchMetar(icao);
      }
      fetchForecast(icao, last.originDetail?.open);
      const destIcao = last.destinationDetail?.icao || null;
      if (destIcao && destIcao !== destWeatherKey) {
        destWeatherKey = destIcao;
        destWeather = null;
        destTaf = null;
        destForecast = null;
        destForecastKey = null;
        fetchDestMetar(destIcao);
        fetchTaf(destIcao);
      }
      fetchDestForecast(destIcao, last.destinationDetail?.open);
      ensureAirports();
      paint();
      if (expanded && skeletonIcao !== last.icao24) {
        lockRowHeights();
        armSkeleton();
      }
    },
    setOnClose(fn) {
      onClose = typeof fn === 'function' ? fn : () => {};
    },
    get expanded() {
      return expanded;
    },
    get folded() {
      return folded;
    },
    get visible() {
      return !root.hidden;
    },
    dispose() {
      stopLocale?.();
      disarmSkeleton();
      clearFoldTimer();
      foldHead?.removeEventListener('pointerdown', onFoldPointerDown);
      root.removeEventListener('pointerup', onFoldPointerUp);
      root.removeEventListener('pointerenter', onFoldPointerEnter);
      root.removeEventListener('pointerleave', onFoldPointerLeave);
      doc.removeEventListener(OVERLAY_OPEN_EVENT, onDockOverlayOpen);
      sheet.dispose();
      lightboxCtl.dispose();
      lightbox.remove();
      root.remove();
    },
  };
}

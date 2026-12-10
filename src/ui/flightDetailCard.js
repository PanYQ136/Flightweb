import { t, onLocaleChange, getLocale } from '../i18n/index.js';
import {
  ASYNC_FIELDS,
  DETAIL_CARD_HTML,
  LABELS,
  LIGHTBOX_HTML,
  PHASE_LABELS,
} from './flightDetailCardContent.js';
import { formatQuantity } from './unitLabels.js';
import {
  flightDetailModel,
  loadAirportLibrary,
  detailText,
  DETAIL_PLACEHOLDER,
  routeProgress,
} from '../data/flightDetailModel.js';
import { fetchPhotoEntries } from '../data/planePhoto.js';
import { trackProfileSeries } from '../data/trackProfile.js';
import { createFlightHistory } from './flightDetailHistory.js';
import {
  formatAgo,
  formatClock,
  historyEntry as buildHistoryEntry,
  historyLabel,
} from './flightDetailFormatters.js';
import { createWeatherFetchers } from './flightDetailWeather.js';

/**
 * R5/R8：选中分层详情卡（DOM，fixed 右下；不占状态栏 layout 断言；非常驻侧栏）。
 * 第一层 = 动态飞行数据（高度/速度/垂直速率/航向，coast 灰化 + STALE）；
 * 展开层 = 全口径字段（呼号/航班号/航司+logo/icao24/注册号/机型全称/机龄、航段
 * IATA+ICAO+中文名+计划/实际/预计、实时经纬度/高度 m+ft/地速 km/h/垂直速率/航向/
 * squawk/更新时间/数据源/新鲜度）+ 高度/速度剖面迷你曲线（复用已缓存航迹，折叠零请求）。
 * 照片：planespotters 远端单源 —— 选中机 hex 变化时经同源 /api/photo-meta
 * （服务端带合规 UA 只转发 JSON）取接口返回的原始图 URL 赋给 img.src；一张加载
 * 失败（error / 1×1）顺延下一张，全部失败或无图走 CSS 斜纹占位，零本地落盘。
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
  // adsb.fi 单机元数据补全：只在 core 字段缺失时补，不覆盖已有 adsbdb 值。
  const metaCache = new Map();
  let metaKey = null;
  // 机场库按分片懒加载：记录当前起降机场代码集合，换机时只补新分片。
  let airportsRequested = false;
  let airportsKey = '';
  // R6：机场库是独立 chunk，加载有真实等待与失败——不能默默停在
  // 「源未提供」，否则用户永远不知道是没数据还是没加载上。
  let airportsState = 'idle'; // idle | loading | done | failed
  let photoSeq = 0;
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
  // 3A：骨架只给异步字段，且「展开后仍等待超过 300ms」才出现。
  // 出现前先把行高钉住，数据到达替换文本时不位移；一次性定时器，dispose 清掉。
  let skeletonOn = false;
  let skeletonTimer = 0;
  let skeletonIcao = null;

  // 收藏/分享历史只落本机，不上传；损坏的 JSON 一律当空记录，不让卡片崩。
  const SHEET_KEY = 'gev:flight-detail-sheet-bottom';
  const SHEET_MIN_BOTTOM = 88;
  const GROUP_KEY = 'gev:flight-detail-open-group';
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

  function paintLabels() {
    root.setAttribute('aria-label', t('Flight details'));
    $('.fd-toggle').textContent = expanded ? t('Collapse') : t('Expand');
    $('.fd-close').textContent = t('Close');
    $('.fd-coast').textContent = t('STALE');
    for (const node of root.querySelectorAll('[data-l]'))
      node.textContent = t(LABELS[node.dataset.l]);
    $('.fd-stale-badge').textContent = t('Stale');
  }

  /** 缺失字段：占位符 + 来源说明（源未提供），不编造、不留 undefined/NaN。
   *  P2-10：括号随界面语言切换——中文用全角，其余语言用半角，避免英文界面
   *  出现「—（Source not provided）」这种中英混排。 */
  const missing = () => {
    const zh = /^zh/.test(getLocale());
    const note = t('Source not provided');
    return zh
      ? `${DETAIL_PLACEHOLDER}（${note}）`
      : `${DETAIL_PLACEHOLDER} (${note})`;
  };
  const fmtCoord = (v, pos, neg) =>
    v == null ? missing() : `${Math.abs(v).toFixed(4)}°${v >= 0 ? pos : neg}`;

  /* ── R6：异步字段的三态渲染 ─────────────────────────────────────
     有值 → 值；等待 → Loading…；失败 → Unavailable + 重试；查完没有 →
     沿用「源未提供」。三态都不改变行高，避免展开区跳动。 */
  const setFieldText = (field, value) => {
    const cell = $(`[data-f="${field}"]`);
    cell.textContent = value;
    cell.removeAttribute('aria-busy');
  };
  const skeletonInto = (cell) => {
    const bar = document.createElement('span');
    bar.className = 'fd-skel';
    bar.setAttribute('aria-hidden', 'true');
    const sr = document.createElement('span');
    sr.className = 'fd-sr';
    sr.textContent = t('Loading…');
    cell.replaceChildren(bar, sr);
    cell.setAttribute('aria-busy', 'true');
  };
  const setAsyncField = (field, value, status, onRetry) => {
    if (value != null) return setFieldText(field, value);
    if (status === 'pending') {
      // 3A：300ms 内到数据就只走文字占位，不闪骨架。
      if (!skeletonOn) return setFieldText(field, t('Loading…'));
      return skeletonInto($(`[data-f="${field}"]`));
    }
    if (status === 'failed') {
      const cell = $(`[data-f="${field}"]`);
      const badge = document.createElement('span');
      badge.className = 'fd-unavail';
      badge.textContent = t('Unavailable');
      cell.replaceChildren(badge);
      cell.removeAttribute('aria-busy');
      if (onRetry) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'fd-retry';
        retry.textContent = t('Retry');
        retry.addEventListener('click', () => onRetry());
        cell.appendChild(retry);
      }
      return;
    }
    return setFieldText(field, missing());
  };

  function routeText(end) {
    // 没有航段就返回 null，让 setAsyncField 按状态决定显示什么：
    // 等待 → 加载中、失败 → 暂不可用+重试、完成但无 → 源未提供。
    if (!end?.code && !end?.iata && !end?.icao) return null;
    const codes = [end.iata, end.icao].filter(Boolean).join('/');
    const zh = /^zh/.test(getLocale());
    // R12：OurAirports 只补英文名，中文优先链不变（nameZh 仍是首选）。
    const fallback = end.open?.nameEn || null;
    const name = zh
      ? end.nameZh || end.name || fallback
      : end.name || fallback || end.nameZh;
    const head = [codes, name].filter(Boolean).join(' ');
    // 计划/实际/预计：源未提供时明确标注，不显示空值。
    const times = ['Scheduled', 'Actual', 'Estimated']
      .map((k, i) => {
        const v = [end.sched, end.actual, end.estimated][i];
        return `${t(k)}: ${v ? v : DETAIL_PLACEHOLDER}`;
      })
      .join(' · ');
    return `${head || DETAIL_PLACEHOLDER}（${times}）`;
  }

  const endLabel = (end) => {
    if (!end?.code && !end?.iata && !end?.icao) return DETAIL_PLACEHOLDER;
    const code = end.iata || end.icao || end.code;
    const zh = /^zh/.test(getLocale());
    const name = zh
      ? end.nameZh || end.name || end.open?.nameEn
      : end.name || end.open?.nameEn || end.nameZh;
    return [code, name].filter(Boolean).join(' ');
  };

  const fmtClock = (ms) => formatClock(ms, getLocale(), DETAIL_PLACEHOLDER);
  const fmtAgo = (ms) => formatAgo(ms, t);
  const historyEntry = (m) => buildHistoryEntry(m);

  /** 卡片顶部的阶段/紧急/失联状态。只显示本轮广播或已上报状态。 */
  function paintBadges(m) {
    const phase = $('.fd-phase');
    phase.hidden = !m;
    if (m) {
      phase.textContent = t(PHASE_LABELS[m.phase] || PHASE_LABELS.cruise);
      phase.dataset.kind = m.phase || 'cruise';
    }
    const emergency = $('.fd-emergency');
    emergency.hidden = !m?.emergency?.kind;
    if (m?.emergency?.kind) {
      emergency.textContent = t(m.emergency.label || 'General emergency');
      emergency.dataset.severity = m.emergency.severity || 'priority';
    }
    const stale = $('.fd-stale-badge');
    stale.hidden = m?.coast !== true;
    const alert = $('.fd-alert-stale');
    alert.hidden = m?.coast !== true;
    if (m?.coast === true) {
      const lastMs = Number.isFinite(m.lastContactMs)
        ? m.lastContactMs
        : m.updatedMs;
      alert.textContent = t(
        'Signal lost · last position {time} · not updating',
      ).replace('{time}', fmtClock(lastMs));
    }
    $('.fd-coast').hidden = true;
  }

  /**
   * 行动行：聚焦当前机 / 打开所属机场 / 复制跟随链接。
   * 只做视图层分发；真正的相机与机场面板由 app/main 注入，避免卡片持有副作用。
   */
  function paintActions(m) {
    const focus = $('.fd-action-focus');
    const airport = $('.fd-action-airport');
    const replay = $('.fd-action-replay');
    const favorite = $('.fd-action-favorite');
    const share = $('.fd-action-share');
    const history = $('.fd-action-history');
    focus.hidden = typeof onFocus !== 'function';
    focus.textContent = t('FOCUS');
    focus.setAttribute(
      'aria-label',
      t('Focus {label}').replace('{label}', m?.callsign || m?.icao24 || ''),
    );
    const code =
      m?.destinationDetail?.icao ||
      m?.destinationDetail?.code ||
      m?.originDetail?.icao ||
      m?.originDetail?.code ||
      '';
    airport.hidden = typeof onAirport !== 'function' || !code;
    airport.textContent = t('Airport');
    if (code) airport.title = code;
    replay.hidden = typeof onReplay !== 'function' || !m?.icao24;
    replay.textContent = t('Replay 24h');
    favorite.hidden = !m?.icao24;
    const fav = isFavorite(m?.icao24);
    favorite.textContent = fav ? t('Favorited') : t('Favorite');
    favorite.setAttribute('aria-pressed', String(fav));
    favorite.dataset.favorite = fav ? 'true' : 'false';
    share.textContent = t('Share');
    share.hidden = !m;
    history.hidden = !m;
    history.textContent = t('History');
    const panel = $('.fd-history');
    history.setAttribute(
      'aria-expanded',
      String(Boolean(panel && !panel.hidden)),
    );
  }

  /** 复制跟随链接；失败时降级到临时 textarea，不弹 prompt。 */
  async function copyShareLink() {
    if (!last?.icao24) return;
    let url = '';
    try {
      const u = new URL(globalThis.location?.href || '');
      u.searchParams.set('sel', last.icao24);
      u.searchParams.delete('verify');
      url = u.toString();
    } catch {
      url = `${globalThis.location?.origin || ''}${globalThis.location?.pathname || '/'}?sel=${encodeURIComponent(last.icao24)}`;
    }
    const status = $('.fd-action-status');
    const flash = (text) => {
      if (!status) return;
      status.textContent = text;
      setTimeout(() => {
        if (status.textContent === text) status.textContent = '';
      }, 1600);
    };
    const remember = () => {
      rememberShare(historyEntry(last));
      paintHistory();
    };
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(url);
      } else {
        throw new Error('clipboard unavailable');
      }
      flash(t('Link copied!'));
      remember();
    } catch {
      try {
        const area = doc.createElement('textarea');
        area.value = url;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        doc.body?.appendChild(area);
        area.select();
        const ok = doc.execCommand?.('copy');
        area.remove();
        if (!ok) throw new Error('copy failed');
        flash(t('Link copied!'));
        remember();
      } catch {
        flash(t('Copy failed'));
      }
    }
  }

  /**
   * 航段摘要：起降端点、直线进度、剩余距离和按当前地速估算的到达时间。
   * 没有起降坐标时只显示端点，不画 0% 进度；不让估算冒充计划时刻。
   * 偏离大圆超过 300 km 时不画进度、不给 ETA，只给直距。
   */
  function paintRouteBrief(m, routeStatus) {
    const box = $('.fd-route-brief');
    const from = m.originDetail;
    const to = m.destinationDetail;
    const hasEndpoints =
      (from?.code || from?.iata || from?.icao) &&
      (to?.code || to?.iata || to?.icao);
    box.hidden = !hasEndpoints;
    if (!hasEndpoints) return;
    const fromBtn = $('.fd-route-from');
    const toBtn = $('.fd-route-to');
    fromBtn.textContent = endLabel(from);
    toBtn.textContent = endLabel(to);
    const fromCode = from.icao || from.code || from.iata || '';
    const toCode = to.icao || to.code || to.iata || '';
    fromBtn.dataset.code = fromCode;
    toBtn.dataset.code = toCode;
    fromBtn.title = fromCode;
    toBtn.title = toCode;
    fromBtn.setAttribute(
      'aria-label',
      t('Open {code} airport').replace('{code}', fromCode),
    );
    toBtn.setAttribute(
      'aria-label',
      t('Open {code} airport').replace('{code}', toCode),
    );
    const track = $('.fd-route-track');
    const fill = $('.fd-route-fill');
    const plane = $('.fd-route-plane');
    const progress = routeProgress(m);
    const routePending = routeStatus === 'pending';
    const routeFailed = routeStatus === 'failed';
    const note = $('.fd-route-note');
    if (!progress) {
      track.hidden = true;
      fill.style.width = '0%';
      plane.style.left = '0%';
      $('.fd-route-progress').textContent = routePending
        ? t('Loading…')
        : routeFailed
          ? t('Route unavailable')
          : t('Route coordinates unavailable');
      $('.fd-route-remaining').textContent = '';
      $('.fd-route-eta').textContent = '';
      note.textContent = routeFailed
        ? t('Route source unavailable · realtime position unaffected')
        : t('Route estimate unavailable');
      return;
    }
    if (progress.offRoute) {
      track.hidden = true;
      fill.style.width = '0%';
      plane.style.left = '0%';
      $('.fd-route-progress').textContent = t('Off route');
      $('.fd-route-remaining').textContent = t('{n} km remaining').replace(
        '{n}',
        String(Math.round(progress.remainingKm)),
      );
      $('.fd-route-eta').textContent = t('No ETA');
      note.textContent = t('Off the great-circle leg · direct distance shown');
      return;
    }
    track.hidden = false;
    fill.style.width = `${progress.percent.toFixed(1)}%`;
    plane.style.left = `${Math.min(100, Math.max(0, progress.percent)).toFixed(1)}%`;
    $('.fd-route-progress').textContent = t('{n}% flown').replace(
      '{n}',
      String(Math.round(progress.percent)),
    );
    $('.fd-route-remaining').textContent = t('{n} km remaining').replace(
      '{n}',
      String(Math.round(progress.remainingKm)),
    );
    $('.fd-route-eta').textContent = progress.etaMs
      ? t('Est. {time}').replace('{time}', fmtClock(progress.etaMs))
      : t('No ETA');
    note.textContent = t('Great-circle estimate · current ground speed');
  }

  /**
   * 航段源状态：区分“源未提供 / 正在取 / 失败可重试”。
   * 没有端点时不再整块静默消失，避免用户把网络失败当成没有航段。
   */
  function paintRouteState(m, routeStatus, retry) {
    const box = $('.fd-route-state');
    const text = $('.fd-route-state-text');
    const retryBtn = $('.fd-route-retry');
    const hasEndpoints = Boolean(
      (m?.originDetail?.code ||
        m?.originDetail?.iata ||
        m?.originDetail?.icao) &&
      (m?.destinationDetail?.code ||
        m?.destinationDetail?.iata ||
        m?.destinationDetail?.icao),
    );
    const failed = routeStatus === 'failed';
    const pending = routeStatus === 'pending';
    if (hasEndpoints && !failed) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    retryBtn.hidden = !failed;
    retryBtn.textContent = t('Retry');
    retryBtn.onclick = failed && retry ? retry : null;
    text.textContent = failed
      ? t('Route source unavailable')
      : pending
        ? t('Loading route…')
        : t('Route source has no leg for this flight');
  }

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
    if (!detail) return detail;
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

  function paintLogo(m) {
    const url = m.logoUrl;
    const failed = Boolean(url) && logoFailedUrl === url;
    if (url && !failed) {
      logo.hidden = false;
      logoBadge.hidden = true;
      logoBadge.textContent = '';
      if (logo.getAttribute('src') !== url) logo.src = url;
      return;
    }
    logo.hidden = true;
    logo.removeAttribute('src');
    logoBadge.textContent = m.airlineIcao || '—';
    logoBadge.hidden = false;
  }

  /** 数据源健康条：只表达“已取到/等待/失败”，不把缺数据包装成正常。 */
  function paintHealth(m, routeStatus, originWeatherStatus, destWeatherStatus) {
    const box = $('.fd-health');
    box.hidden = !m;
    if (!m) return;
    $('.fd-health-feed').textContent =
      m.source || m.sourceMode || t('Data source');
    const chip = (key, label, state) => {
      const el = $(`.fd-health-chip[data-health="${key}"]`);
      el.textContent = label;
      el.dataset.state = state;
    };
    chip('position', t('Position'), m.coast ? 'warn' : 'ok');
    const hasRoute = Boolean(
      (m.originDetail?.code || m.originDetail?.iata || m.originDetail?.icao) &&
      (m.destinationDetail?.code ||
        m.destinationDetail?.iata ||
        m.destinationDetail?.icao),
    );
    const routeState = !hasRoute
      ? routeStatus === 'failed'
        ? 'bad'
        : routeStatus === 'pending'
          ? 'warn'
          : 'idle'
      : routeStatus === 'failed'
        ? 'bad'
        : routeStatus === 'pending'
          ? 'warn'
          : routeStatus === 'done'
            ? 'ok'
            : 'idle';
    chip('route', t('Route'), routeState);
    const weatherState = (() => {
      const states = [originWeatherStatus, destWeatherStatus];
      if (states.includes('failed')) return 'bad';
      if (states.includes('pending')) return 'warn';
      if (states.includes('done')) return 'ok';
      return 'idle';
    })();
    chip('weather', t('Weather'), weatherState);
    const hasPhoto =
      Boolean(photoLarge.getAttribute('src')) &&
      !photoLarge.classList.contains('is-placeholder');
    chip('photo', t('Photo'), hasPhoto ? 'ok' : photoSeq ? 'warn' : 'idle');
  }

  /** 收藏/分享历史面板：只列本机记录，点击项会重新选中该机。 */
  function paintHistory() {
    const box = $('.fd-history');
    if (!box || box.hidden) return;
    const history = readHistory();
    const favoriteWrap = $('.fd-history-favorites');
    const shareWrap = $('.fd-history-shares');
    favoriteWrap.replaceChildren();
    shareWrap.replaceChildren();
    const heading = (text) => {
      const el = doc.createElement('div');
      el.className = 'fd-history-label';
      el.textContent = text;
      return el;
    };
    const row = (entry, kind) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'fd-history-row';
      btn.textContent = historyLabel(entry);
      btn.title = `${fmtClock(entry.ts)} · ${fmtAgo(entry.ts)}`;
      if (typeof onSelect === 'function') {
        btn.addEventListener('click', () => {
          onSelect(entry.icao);
          box.hidden = true;
        });
      } else {
        btn.disabled = true;
      }
      return btn;
    };
    favoriteWrap.appendChild(heading(t('Favorites')));
    if (history.favorites.length === 0) {
      const empty = doc.createElement('span');
      empty.className = 'fd-history-empty';
      empty.textContent = t('No favorites yet');
      favoriteWrap.appendChild(empty);
    } else {
      for (const entry of history.favorites)
        favoriteWrap.appendChild(row(entry, 'favorite'));
    }
    shareWrap.appendChild(heading(t('Recent shares')));
    if (history.shares.length === 0) {
      const empty = doc.createElement('span');
      empty.className = 'fd-history-empty';
      empty.textContent = t('No shared links yet');
      shareWrap.appendChild(empty);
    } else {
      for (const entry of history.shares)
        shareWrap.appendChild(row(entry, 'share'));
    }
    $('.fd-history-clear').textContent = t('Clear');
  }

  /** 分组默认策略：优先上次手动打开的组；首次按飞行阶段落到位置/气象。 */
  const BLOCK_KEYS = ['ident', 'flightlog', 'ops', 'weather', 'diag'];
  let applyingGroup = false;
  let groupFlightId = null;
  function defaultBlock(m) {
    if (!m?.phase) return 'ident';
    if (m.phase === 'ground' || m.phase === 'approach') return 'ops';
    if (m.phase === 'cruise' || m.phase === 'climb' || m.phase === 'descent')
      return 'weather';
    return 'ident';
  }
  function applyGroupPolicy(m) {
    let saved = null;
    try {
      saved = safeStorage()?.getItem(GROUP_KEY) || null;
    } catch {
      saved = null;
    }
    const block = BLOCK_KEYS.includes(saved) ? saved : defaultBlock(m);
    applyingGroup = true;
    for (const details of root.querySelectorAll('details[data-block]')) {
      details.open = details.dataset.block === block;
    }
    applyingGroup = false;
  }
  for (const details of root.querySelectorAll('details[data-block]')) {
    details.querySelector('summary')?.addEventListener('click', () => {
      const commit = () => {
        if (applyingGroup || !details.open) return;
        for (const other of root.querySelectorAll('details[data-block]')) {
          if (other !== details) other.open = false;
        }
        try {
          safeStorage()?.setItem(GROUP_KEY, details.dataset.block);
        } catch {
          /* 无存储时仍保留本次展开，不阻塞。 */
        }
      };
      if (typeof globalThis.queueMicrotask === 'function') {
        globalThis.queueMicrotask(commit);
      } else {
        Promise.resolve().then(commit);
      }
    });
  }

  function paint() {
    paintLabels();
    if (!last) return;
    const m = last;
    paintActions(m);
    $('.fd-callsign').textContent = detailText(m.callsign || m.registration);
    const zh = /^zh/.test(getLocale());
    $('.fd-airline-name').textContent = detailText(
      zh ? m.airlineNameZh || m.airlineName : m.airlineName || m.airlineNameZh,
    );
    paintLogo(m);
    if (photo.dataset.hex !== m.icao24) {
      photo.dataset.hex = m.icao24;
      // 换机：远端单源，经同源元数据端点取原图 URL 候选（零本地落盘）。
      // seq 防竞态——慢响应不得覆盖后来选中的机。
      const seq = ++photoSeq;
      photoList = [];
      photoIndex = 0;
      currentPhotoEntry = null;
      closeLightbox();
      photo.removeAttribute('src');
      photo.classList.remove('is-placeholder');
      photoLarge.removeAttribute('src');
      photoLarge.classList.remove('is-placeholder');
      photoCredit.hidden = true;
      photoCredit.removeAttribute('href');
      photoCredit.textContent = '';
      fetchPhotoEntries(m.icao24).then((list) => {
        if (seq !== photoSeq) return;
        photoList = list;
        photoIndex = 0;
        showPhotoAt(0);
      });
    }
    const photoAlt = [
      m.registration,
      m.typeFullName || m.typeCode,
      /^zh/.test(getLocale())
        ? m.airlineNameZh || m.airlineName
        : m.airlineName || m.airlineNameZh,
    ]
      .filter(Boolean)
      .join(' ');
    photo.alt = photoAlt || t('Aircraft photo');
    photoLarge.alt = photo.alt;
    const set = (f, v) => {
      $(`[data-f="${f}"]`).textContent = v;
    };
    set(
      'altitude',
      m.onGround
        ? t('Ground')
        : m.altitudeFt == null
          ? DETAIL_PLACEHOLDER
          : formatQuantity(m.altitudeFt, 'ft'),
    );
    set(
      'speed',
      m.speedKt == null ? DETAIL_PLACEHOLDER : formatQuantity(m.speedKt, 'kt'),
    );
    set(
      'vrate',
      m.onGround
        ? DETAIL_PLACEHOLDER
        : m.verticalRateMps == null
          ? DETAIL_PLACEHOLDER
          : // P2-10：垂直速率统一 1 位小数（原 Intl 默认 3 位，同屏出现 0 / 9.1 / 3.922 三种格式）。
            formatQuantity(m.verticalRateMps, 'm/s', {
              maximumFractionDigits: 1,
            }),
    );
    set(
      'heading',
      m.trackDeg == null ? DETAIL_PLACEHOLDER : `${Math.round(m.trackDeg)}°`,
    );
    set('flightNo', detailText(m.flightNo));
    // R6：机型/注册号/机龄同属异步补全，三态共用同一份状态。
    const enr = m.enrichment || {};
    const enrStatus =
      retryPendingIcao === m.icao24 &&
      (enr.type === 'none' || enr.type === 'failed')
        ? 'pending'
        : enr.type || 'none';
    const retryEnrichment = () => {
      retryPendingIcao = m.icao24;
      // 解耦：卡片不知道 flights 实例，只发事件；app 层转成 retryDetail()。
      const Ctor = doc.defaultView?.CustomEvent || globalThis.CustomEvent;
      if (typeof Ctor === 'function') {
        root.dispatchEvent(
          new Ctor('gev:detail-retry', {
            bubbles: true,
            detail: { icao24: m.icao24 },
          }),
        );
      }
      paint();
    };
    setAsyncField(
      'type',
      m.typeFullName || m.typeCode || null,
      enrStatus,
      retryEnrichment,
    );
    setAsyncField(
      'registration',
      m.registration || null,
      enrStatus,
      retryEnrichment,
    );
    setAsyncField(
      'age',
      m.ageYears == null
        ? null
        : t(m.ageApproximate ? '~{n} years' : '{n} years').replace(
            '{n}',
            String(m.ageYears),
          ),
      enrStatus,
      retryEnrichment,
    );
    set('icao24', detailText(m.icao24));
    set('squawk', m.squawk == null ? missing() : detailText(m.squawk));
    set('lat', fmtCoord(m.latitude, 'N', 'S'));
    set('lon', fmtCoord(m.longitude, 'E', 'W'));
    set(
      'altM',
      m.altitudeM == null ? missing() : `${Math.round(m.altitudeM)} m`,
    );
    set('speedKmh', m.speedKmh == null ? missing() : `${m.speedKmh} km/h`);
    set(
      'updated',
      m.updatedMs == null
        ? missing()
        : new Date(m.updatedMs).toLocaleTimeString(getLocale(), {
            hour12: false,
          }),
    );
    set(
      'lastContact',
      m.lastContactMs == null
        ? missing()
        : `${new Date(m.lastContactMs).toLocaleTimeString(getLocale(), {
            hour12: false,
          })} · ${fmtAgo(m.lastContactMs)}`,
    );
    set('source', detailText(m.source || m.sourceMode));
    set(
      'freshness',
      m.updatedMs == null
        ? missing()
        : t('{n} s ago').replace(
            '{n}',
            String(Math.max(0, Math.round((Date.now() - m.updatedMs) / 1000))),
          ),
    );
    // R6：航段走 adsbdb 异步补全（r: 键），与机型同一套三态与重试。
    const routeStatus =
      retryPendingIcao === m.icao24 &&
      (enr.route === 'none' || enr.route === 'failed')
        ? 'pending'
        : enr.route || 'none';
    setAsyncField(
      'origin',
      routeText(m.originDetail),
      routeStatus,
      retryEnrichment,
    );
    setAsyncField(
      'destination',
      routeText(m.destinationDetail),
      routeStatus,
      retryEnrichment,
    );
    // R12：METAR 天气只显示服务端已取回的真实字段；空/失败一律"源未提供"。
    const w = weather?.metar;
    const originIcao = m.originDetail?.icao || null;
    const metarStatus = !originIcao
      ? 'none'
      : weather?.icao === originIcao
        ? weather.unavailable === true
          ? 'failed'
          : 'done'
        : 'pending';
    setAsyncField(
      'weather',
      weather?.icao === originIcao && w
        ? [
            w.category,
            w.tempC == null ? null : `${w.tempC}°C`,
            w.windSpeedKt == null
              ? null
              : `${Math.round(w.windDirDeg ?? 0)}°/${w.windSpeedKt}kt`,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      metarStatus,
      originIcao
        ? () => {
            weather = null;
            weatherKey = originIcao;
            fetchMetar(originIcao);
            paint();
          }
        : null,
    );
    // R13：当前天气多源链（和风 → 心知 → Open-Meteo），与 METAR 并列、独立降级。
    const fc = forecast?.weather;
    const fcStatus = !originIcao
      ? 'none'
      : forecast?.icao === originIcao
        ? forecast.unavailable === true
          ? 'failed'
          : 'done'
        : forecastKey === originIcao
          ? 'pending'
          : 'none';
    setAsyncField(
      'forecast',
      forecast?.icao === originIcao && fc
        ? [
            fc.condition,
            fc.tempC == null ? null : `${fc.tempC}${fc.tempUnit}`,
            fc.precipitationMm == null
              ? null
              : `${fc.precipitationMm} ${fc.precipitationUnit}`,
            fc.windSpeedKmh == null ? null : `${fc.windSpeedKmh} km/h`,
            fc.source || null,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      fcStatus,
      originIcao
        ? () => {
            forecast = null;
            forecastKey = null;
            fetchForecast(originIcao, m.originDetail?.open);
            paint();
          }
        : null,
    );
    // 到达机场：METAR / 当前天气多源 / TAF 独立降级；只展示服务端真实返回，
    // 缺数据时明确“源未提供/不可用”，不用出发机场天气冒充到达天气。
    const destIcao = m.destinationDetail?.icao || null;
    const destMetarStatus = !destIcao
      ? 'none'
      : destWeather?.icao === destIcao
        ? destWeather.unavailable === true
          ? 'failed'
          : 'done'
        : 'pending';
    const destW = destWeather?.metar;
    setAsyncField(
      'destWeather',
      destWeather?.icao === destIcao && destW
        ? [
            destW.category,
            destW.tempC == null ? null : `${destW.tempC}°C`,
            destW.windSpeedKt == null
              ? null
              : `${Math.round(destW.windDirDeg ?? 0)}°/${destW.windSpeedKt}kt`,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      destMetarStatus,
      destIcao
        ? () => {
            destWeather = null;
            destWeatherKey = destIcao;
            fetchDestMetar(destIcao);
            paint();
          }
        : null,
    );
    const destFcStatus = !destIcao
      ? 'none'
      : destForecast?.icao === destIcao
        ? destForecast.unavailable === true
          ? 'failed'
          : 'done'
        : destForecastKey === destIcao
          ? 'pending'
          : 'none';
    const destFc = destForecast?.weather;
    setAsyncField(
      'destForecast',
      destForecast?.icao === destIcao && destFc
        ? [
            destFc.condition,
            destFc.tempC == null ? null : `${destFc.tempC}${destFc.tempUnit}`,
            destFc.precipitationMm == null
              ? null
              : `${destFc.precipitationMm} ${destFc.precipitationUnit}`,
            destFc.windSpeedKmh == null ? null : `${destFc.windSpeedKmh} km/h`,
            destFc.source || null,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      destFcStatus,
      destIcao
        ? () => {
            destForecast = null;
            destForecastKey = null;
            fetchDestForecast(destIcao, m.destinationDetail?.open);
            paint();
          }
        : null,
    );
    const tafRaw = destTaf?.taf?.raw || null;
    const tafStatus = !destIcao
      ? 'none'
      : destTaf?.icao === destIcao
        ? destTaf.unavailable === true
          ? 'failed'
          : tafRaw
            ? 'done'
            : 'none'
        : 'pending';
    setAsyncField(
      'destTafState',
      tafRaw ? t('TAF forecast') : null,
      tafStatus,
      destIcao
        ? () => {
            destTaf = null;
            fetchTaf(destIcao);
            paint();
          }
        : null,
    );
    const tafBox = $('.fd-taf');
    tafBox.hidden = !tafRaw;
    if (tafRaw) {
      // 数据到了就把原文展开，避免只看到一个「TAF 预报」标题还要再点一次。
      // 同一机场只自动展开一次，用户手动收起后轮询不会反复弹开。
      if (tafAutoIcao !== destIcao) {
        tafBox.open = true;
        tafAutoIcao = destIcao;
      }
      $('.fd-taf-summary').textContent = t('TAF forecast');
      $('.fd-taf-raw').textContent = tafRaw;
    } else {
      tafAutoIcao = null;
      $('.fd-taf-raw').textContent = '';
    }
    // R13：OurAirports VHF 频率（additive）。只展示服务端已入库的真实条目，
    // 按 type/mhz 压缩到 3 条，缺失一律"源未提供"，不编造。
    const freqs = m.originDetail?.open?.frequencies || [];
    const freqStatus =
      airportsState === 'loading'
        ? 'pending'
        : airportsState === 'failed'
          ? 'failed'
          : 'done';
    setAsyncField(
      'freq',
      freqs.length
        ? freqs
            .slice(0, 3)
            .map((f) => `${f.type || 'VHF'} ${f.mhz.toFixed(3)}`)
            .join(' · ')
        : null,
      freqStatus,
      retryAirports,
    );
    root.classList.toggle('is-coast', m.coast === true);
    root.classList.toggle('is-expanded', expanded === true);
    paintBadges(m);
    paintRouteBrief(m, routeStatus);
    paintRouteState(m, routeStatus, retryEnrichment);
    paintHealth(m, routeStatus, metarStatus, destMetarStatus);
    $('.fd-coast').hidden = true;
    // R6：选中态涂装边界标注（近似家族涂装 / 无 UV 底漆），不标注即视为精确涂装。
    const notes = [];
    if (m.paintApproximate)
      notes.push(t('Approximate type — livery is same-family illustration'));
    if (m.paintGuess)
      notes.push(t('Illustrative livery — same-family airline'));
    if (m.paintNoUv) notes.push(t('No livery texture for this type'));
    const note = $('.fd-paint-note');
    note.textContent = notes.join(' · ');
    note.hidden = notes.length === 0;
    $('.fd-more').hidden = !expanded;
    $('.fd-toggle').setAttribute('aria-expanded', String(expanded));
    paintFlightLog(m);
    paintProfile();
  }

  // 远端单源：保留完整候选数组，供灯箱上一张/下一张；一张加载失败才顺延。
  /** @type {Array<{src:string, photographer:string|null, link:string|null}>} */
  let photoList = [];
  let photoIndex = 0;
  let currentPhotoEntry = null;
  let lightboxReturnFocus = null;
  const setPhotoCredit = (entry, target = photoCredit) => {
    if (!entry) {
      target.hidden = true;
      target.removeAttribute('href');
      target.textContent = '';
      return;
    }
    const author = entry.photographer
      ? `© ${entry.photographer} · Planespotters`
      : 'Planespotters';
    target.textContent = author;
    target.hidden = false;
    if (entry.link) {
      target.href = entry.link;
      target.title = t('Open original photo');
    } else {
      target.removeAttribute('href');
      target.removeAttribute('title');
    }
  };
  const showPhotoAt = (index) => {
    const entry = photoList[index];
    if (entry?.src) {
      photoIndex = index;
      currentPhotoEntry = entry;
      photo.src = entry.src;
      photoLarge.src = entry.src;
      photoLarge.classList.remove('is-placeholder');
      setPhotoCredit(entry);
    } else {
      photoIndex = index;
      currentPhotoEntry = null;
      photo.removeAttribute('src');
      photo.classList.add('is-placeholder');
      photoLarge.removeAttribute('src');
      photoLarge.classList.add('is-placeholder');
      setPhotoCredit(null);
    }
  };
  function advancePhoto() {
    photoSeq++; // 使在途 fetch 的响应失效，避免竞态复活坏图
    photoIndex += 1;
    if (photoIndex >= photoList.length) {
      photoIndex = photoList.length;
      showPhotoAt(photoIndex);
      return;
    }
    showPhotoAt(photoIndex);
  }
  const lightboxParts = {
    box: lightbox,
    img: lightbox.querySelector('.fd-lightbox-img'),
    credit: lightbox.querySelector('.fd-lightbox-credit'),
    count: lightbox.querySelector('.fd-lightbox-count'),
    close: lightbox.querySelector('.fd-lightbox-close'),
    prev: lightbox.querySelector('.fd-lightbox-prev'),
    next: lightbox.querySelector('.fd-lightbox-next'),
  };
  const paintLightbox = () => {
    if (lightbox.hidden) return;
    const entry = photoList[photoIndex] || currentPhotoEntry;
    if (!entry?.src) {
      lightboxParts.img.removeAttribute('src');
      lightboxParts.credit.hidden = true;
      lightboxParts.count.textContent = '';
      return;
    }
    lightboxParts.img.src = entry.src;
    lightboxParts.img.alt = photoLarge.alt || t('Aircraft photo');
    setPhotoCredit(entry, lightboxParts.credit);
    lightboxParts.count.textContent = `${photoIndex + 1} / ${photoList.length || 1}`;
    lightboxParts.prev.disabled = photoList.length < 2;
    lightboxParts.next.disabled = photoList.length < 2;
  };
  function openLightbox() {
    if (!currentPhotoEntry?.src) return;
    lightboxReturnFocus = doc.activeElement;
    lightbox.hidden = false;
    lightboxParts.box.classList.add('is-open');
    paintLightbox();
    lightboxParts.close.focus();
  }
  function closeLightbox() {
    if (lightbox.hidden) return;
    lightbox.hidden = true;
    lightboxParts.box.classList.remove('is-open');
    lightboxParts.img.removeAttribute('src');
    if (lightboxReturnFocus?.focus) lightboxReturnFocus.focus();
    lightboxReturnFocus = null;
  }
  const stepLightbox = (delta) => {
    if (photoList.length < 2) return;
    photoIndex = (photoIndex + delta + photoList.length) % photoList.length;
    showPhotoAt(photoIndex);
    paintLightbox();
  };
  lightboxParts.close.addEventListener('click', closeLightbox);
  lightboxParts.prev.addEventListener('click', () => stepLightbox(-1));
  lightboxParts.next.addEventListener('click', () => stepLightbox(1));
  lightbox.addEventListener('click', (event) => {
    if (event.target === lightbox) closeLightbox();
  });
  const onLightboxKey = (event) => {
    if (lightbox.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeLightbox();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      stepLightbox(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepLightbox(1);
    }
  };
  doc.addEventListener('keydown', onLightboxKey);
  $('.fd-photo-open').addEventListener('click', openLightbox);
  photoLarge.addEventListener('click', openLightbox);
  photoLarge.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openLightbox();
    }
  });
  photo.addEventListener('error', advancePhoto);
  photo.addEventListener('load', () => {
    if (photo.naturalWidth <= 1 || photo.naturalHeight <= 1) {
      advancePhoto();
      return;
    }
    photo.classList.remove('is-placeholder');
  });
  photoLarge.addEventListener('error', () => {
    photoLarge.removeAttribute('src');
    photoLarge.classList.add('is-placeholder');
  });
  photoLarge.addEventListener('load', () => {
    if (photoLarge.naturalWidth <= 1 || photoLarge.naturalHeight <= 1) {
      photoLarge.removeAttribute('src');
      photoLarge.classList.add('is-placeholder');
      return;
    }
    photoLarge.classList.remove('is-placeholder');
  });
  logo.addEventListener('error', () => {
    logoFailedUrl = logo.getAttribute('src');
    logo.hidden = true;
    logoBadge.textContent = last?.airlineIcao || '—';
    logoBadge.hidden = false;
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

  $('.fd-block-flightlog')?.addEventListener('toggle', () => {
    if (!last) return;
    const block = $('.fd-block-flightlog');
    if (block.open) {
      ensureFlightLog(last.icao24);
      paintFlightLog(last);
    }
  });

  $('.fd-toggle').addEventListener('click', () => {
    expanded = !expanded;
    paint();
    if (expanded) {
      // 3A：先把每行当前高度钉住，再等 300ms 决定要不要出骨架——
      // 短请求不会闪骨架，长请求出现骨架时行高已经被锁住，数据到达不跳。
      lockRowHeights();
      armSkeleton();
    } else {
      disarmSkeleton();
      // 收起后再展开允许重试上一次失败的航迹请求；已缓存的机不会重发。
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
  $('.fd-action-share').addEventListener('click', () => void copyShareLink());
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
    rememberFavorite(historyEntry(last), on);
    paint();
    paintHistory();
  });
  $('.fd-action-history').addEventListener('click', () => {
    const box = $('.fd-history');
    box.hidden = !box.hidden;
    $('.fd-action-history').setAttribute('aria-expanded', String(!box.hidden));
    if (!box.hidden) paintHistory();
  });
  $('.fd-history-clear').addEventListener('click', () => {
    writeHistory({ favorites: [], shares: [] });
    paintHistory();
  });

  const stopLocale = onLocaleChange(() => paint());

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

  /* ── 手机底部抽屉：拖动改 bottom，松手记忆位置；桌面完全不接管 ── */
  const isMobile = () =>
    Boolean(doc.defaultView?.matchMedia?.('(max-width: 720px)').matches);
  const readSheetBottom = () => {
    try {
      const raw = safeStorage()?.getItem(SHEET_KEY);
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  };
  const maxSheetBottom = () => {
    const vh = doc.defaultView?.innerHeight || 800;
    const h = root.getBoundingClientRect().height || 0;
    return Math.max(SHEET_MIN_BOTTOM, vh - h - 8);
  };
  const applySheetPosition = () => {
    if (!isMobile()) {
      root.style.bottom = '';
      return;
    }
    const saved = readSheetBottom();
    if (saved != null) {
      root.style.bottom = `${Math.min(
        maxSheetBottom(),
        Math.max(SHEET_MIN_BOTTOM, saved),
      )}px`;
    } else if (!dragState) {
      root.style.bottom = '';
    }
  };
  let dragState = null;
  const onDragStart = (event) => {
    if (!isMobile() || event.button !== 0) return;
    if (event.target?.closest?.('button, a')) return;
    const rect = root.getBoundingClientRect();
    const vh = doc.defaultView?.innerHeight || 800;
    dragState = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startBottom: vh - rect.bottom,
    };
    root.classList.add('is-dragging');
    try {
      root.setPointerCapture?.(event.pointerId);
    } catch {
      /* 不支持 pointer capture 时 document 监听仍可拖动。 */
    }
    event.preventDefault();
  };
  const onDragMove = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const next = Math.min(
      maxSheetBottom(),
      Math.max(
        SHEET_MIN_BOTTOM,
        dragState.startBottom - (event.clientY - dragState.startY),
      ),
    );
    root.style.bottom = `${next}px`;
  };
  const onDragEnd = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const bottom = parseFloat(root.style.bottom || '');
    if (Number.isFinite(bottom)) {
      try {
        safeStorage()?.setItem(SHEET_KEY, String(Math.round(bottom)));
      } catch {
        /* 无存储时仍保留本次位置。 */
      }
    }
    dragState = null;
    root.classList.remove('is-dragging');
  };
  const onSheetResize = () => {
    if (dragState) return;
    applySheetPosition();
    if (isMobile() && root.style.bottom && root.style.bottom !== 'auto') {
      root.style.bottom = `${Math.min(
        maxSheetBottom(),
        Math.max(
          SHEET_MIN_BOTTOM,
          parseFloat(root.style.bottom) || SHEET_MIN_BOTTOM,
        ),
      )}px`;
    }
  };
  root.querySelector('.fd-head')?.addEventListener('pointerdown', onDragStart);
  doc.addEventListener('pointermove', onDragMove);
  doc.addEventListener('pointerup', onDragEnd);
  doc.addEventListener('pointercancel', onDragEnd);
  doc.defaultView?.addEventListener('resize', onSheetResize);

  /* ── 卡片自身折叠：头部小条 ↔ 完整详情（350ms 果冻曲线由 CSS 负责）──
     移动端头部已被 pointerdown 拖拽占用且 preventDefault 会吞掉兼容 click，
     所以用 pointerdown/up 自己判“点按 ≈ 位移 < 6px”，鼠标与触屏同一套；
     拖动挪卡片不算点击。按钮/链接（照片、展开、关闭）保持各自动作。 */
  let folded = false;
  let foldPinned = true; // 默认完整展开并钉住
  let foldPeek = false; // 悬停临时展开，未钉住
  let foldTimer = 0;
  let foldTap = null;

  const OVERLAY_OPEN_EVENT = 'flight-dock-overlay-open';
  const DETAIL_OVERLAY_ID = 'detail';
  // 详情卡展开即宣告自己是当前唯一展开的面板：底坞各二级面板收到后自行收起。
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

  // 互斥：其它任一浮层（搜索/工作台/回放/设置/天气）展开时，详情卡退成标题小条，
  // 保留当前航班上下文但不与面板抢地方；用户再点小条即恢复完整详情。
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
    foldPinned = true;
    setFolded(false);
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
    if (moved > 6) return; // 拖动挪卡片不算点击
    clearFoldTimer();
    if (folded) {
      foldPinned = true;
      foldPeek = false;
      setFolded(false);
      return;
    }
    // 悬停刚展开还没钉住时，第一下点击只钉住；已钉住再点才收起。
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
  // pointerup 挂根节点：移动端拖拽会 setPointerCapture 到卡片根，事件不再
  // 经过头部；挂 root 才能同时收到“点按”和“拖完松手”两种 pointerup。
  root.addEventListener('pointerup', onFoldPointerUp);
  root.addEventListener('pointerenter', onFoldPointerEnter);
  root.addEventListener('pointerleave', onFoldPointerLeave);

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
      // 换机/重新出现时回到完整详情，不把上一架的折叠态带过来；
      // 同时宣告展开，让底坞面板先让位。
      if (wasHidden && last) {
        resetFold();
        announceDetailOpen();
      }
      applySheetPosition();
      // 换机时清掉「重试中」标记，避免把上一架的 Loading 状态带过来。
      if (retryPendingIcao && retryPendingIcao !== last?.icao24)
        retryPendingIcao = null;
      // 3A：换机同时收掉骨架与钉住的行高，新飞机重新量。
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
        applyGroupPolicy(last);
        closeLightbox();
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
      // 3A：展开状态下第一次看到这架飞机（或换机后）才重新量行高并起 300ms 判定。
      // 同一架飞机不重复起表，避免每次轮询都把骨架重置。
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
      doc.removeEventListener('keydown', onLightboxKey);
      doc.removeEventListener('pointermove', onDragMove);
      doc.removeEventListener('pointerup', onDragEnd);
      doc.removeEventListener('pointercancel', onDragEnd);
      doc.defaultView?.removeEventListener('resize', onSheetResize);
      lightbox.remove();
      root.remove();
    },
  };
}

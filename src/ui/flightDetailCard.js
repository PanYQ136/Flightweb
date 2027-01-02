import { t, onLocaleChange, getLocale } from '../i18n/index.js';
import {
  ASYNC_FIELDS,
  DETAIL_CARD_HTML,
  LIGHTBOX_HTML,
} from './flightDetailCardContent.js';
import {
  DETAIL_PLACEHOLDER,
  flightDetailModel,
} from '../data/flightDetailModel.js';
import { createFlightHistory } from './flightDetailHistory.js';
import {
  formatClock,
  historyEntry as buildHistoryEntry,
} from './flightDetailFormatters.js';
import { createFlightDetailCardLightbox } from './flightDetailCardLightbox.js';
import { createFlightDetailCardSheet } from './flightDetailCardSheet.js';
import { createFlightDetailCardPaint } from './flightDetailCardPaint.js';
import { createFlightDetailSources } from './flightDetailCardSources.js';
import { createFlightDetailPanels } from './flightDetailCardPanels.js';
import {
  cardModelSpecFor,
  createFlightCardModelStage,
} from '../three/flightCardModel/stage.js';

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
  getMode = null,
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
  // A failed logo URL is remembered per-airline so switching back does not
  // retry a 404 every paint. Missing/unknown airline falls back to its ICAO
  // code instead of leaving an empty gap.
  let logoFailedUrl = null;
  let onClose = () => {};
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
  const sources = createFlightDetailSources({
    root,
    getLast: () => last,
    getLastDetail: () => lastDetail,
    setLast: (model) => {
      last = model;
    },
    getProfileSeries,
    repaint: () => paint(),
  });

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

  const panels = createFlightDetailPanels({
    doc,
    $,
    getLast: () => last,
    isExpanded: () => expanded,
    getProfileSeries,
    fmtClock,
    sources,
  });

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
    getMode,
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
      return sources.state.weather;
    },
    set weather(value) {
      sources.state.weather = value;
    },
    get weatherKey() {
      return sources.state.weatherKey;
    },
    set weatherKey(value) {
      sources.state.weatherKey = value;
    },
    get forecast() {
      return sources.state.forecast;
    },
    set forecast(value) {
      sources.state.forecast = value;
    },
    get forecastKey() {
      return sources.state.forecastKey;
    },
    set forecastKey(value) {
      sources.state.forecastKey = value;
    },
    get destWeather() {
      return sources.state.destWeather;
    },
    set destWeather(value) {
      sources.state.destWeather = value;
    },
    get destWeatherKey() {
      return sources.state.destWeatherKey;
    },
    set destWeatherKey(value) {
      sources.state.destWeatherKey = value;
    },
    get destTaf() {
      return sources.state.destTaf;
    },
    set destTaf(value) {
      sources.state.destTaf = value;
    },
    get destForecast() {
      return sources.state.destForecast;
    },
    set destForecast(value) {
      sources.state.destForecast = value;
    },
    get destForecastKey() {
      return sources.state.destForecastKey;
    },
    set destForecastKey(value) {
      sources.state.destForecastKey = value;
    },
    get tafAutoIcao() {
      return sources.state.tafAutoIcao;
    },
    set tafAutoIcao(value) {
      sources.state.tafAutoIcao = value;
    },
    get airportsState() {
      return sources.airportsState;
    },
    get photoRequestSeq() {
      return lightboxCtl.requestSeq;
    },
    fetchMetar: sources.fetchMetar,
    fetchForecast: sources.fetchForecast,
    fetchDestMetar: sources.fetchDestMetar,
    fetchDestForecast: sources.fetchDestForecast,
    fetchTaf: sources.fetchTaf,
    retryAirports: sources.retryAirports,
    paintFlightLog: panels.paintFlightLog,
    paintRotation: panels.paintRotation,
    paintCabin: panels.paintCabin,
    paintProfile: panels.paintProfile,
  });
  const paint = paintCtl.paint;
  paintCtl.bindGroups();

  /* ── 3D 机模：独立 three.js 舞台，只在「3D 机模」块打开时懒加载 ──
     three 不在详情卡主 chunk 里：createFlightCardModelStage 只在第一次
     show() 时动态 import('./viewer.js')；块收起/卡片折叠只 pause，销毁才 dispose。 */
  const modelDetails = $('.fd-block-model');
  let modelState = 'idle';
  const modelStage = modelDetails
    ? createFlightCardModelStage({
        container: $('.fd-model-stage'),
        reducedMotion: prefersReducedMotion(),
        onState: (state, info) => {
          modelState = state;
          paintModelStatus();
          // 轻量观测点：验证脚本 / 其它 UI 可监听 3D 机模状态变化，不暴露内部对象。
          root.dispatchEvent(
            new CustomEvent('flight-detail-model', {
              detail: {
                state,
                url: info?.url || null,
                pose: info?.pose || null,
                error: info?.error
                  ? String(info.error.message || info.error)
                  : null,
              },
              bubbles: true,
            }),
          );
        },
        onPose: (pose) => {
          root.dispatchEvent(
            new CustomEvent('flight-detail-model-pose', {
              detail: {
                gear: pose?.gear ?? null,
                flaps: pose?.flaps ?? null,
                anims: pose?.anims ?? 0,
              },
              bubbles: true,
            }),
          );
        },
      })
    : null;

  function prefersReducedMotion() {
    try {
      return (
        globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ===
        true
      );
    } catch {
      return false;
    }
  }

  function paintModelStatus() {
    const status = $('.fd-model-status');
    if (!status) return;
    const text =
      modelState === 'loading'
        ? t('Loading 3D model…')
        : modelState === 'error' || modelState === 'contextlost'
          ? t('3D preview unavailable')
          : '';
    status.textContent = text;
    status.hidden = !text;
  }

  /** 只有卡片可见、展开、未折叠且「3D 机模」块打开时才加载/恢复渲染。 */
  function syncModelStage() {
    if (!modelStage || !modelDetails) return;
    const active = !root.hidden && expanded && !folded && modelDetails.open;
    if (!active) {
      modelStage.hide();
      return;
    }
    if (last) void modelStage.show(cardModelSpecFor(last));
  }

  modelDetails?.addEventListener('toggle', () => syncModelStage());

  $('.fd-block-flightlog')?.addEventListener('toggle', () => {
    if (!last) return;
    const block = $('.fd-block-flightlog');
    if (block.open) {
      sources.ensureFlightLog(last.icao24);
      panels.paintFlightLog(last);
    }
  });
  $('.fd-block-variflight-ops')?.addEventListener('toggle', () => {
    if (!last) return;
    const block = $('.fd-block-variflight-ops');
    if (block.open) {
      sources.ensureVariflight('ops', last);
      panels.paintRotation(last);
    }
  });
  $('.fd-block-variflight-cabin')?.addEventListener('toggle', () => {
    if (!last) return;
    const block = $('.fd-block-variflight-cabin');
    if (block.open) {
      sources.ensureVariflight('cabin', last);
      panels.paintCabin(last);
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
      sources.resetProfileLookup();
    }
    syncModelStage();
  });
  $('.fd-close').addEventListener('click', () => onClose());
  $('.fd-action-focus').addEventListener('click', () => {
    if (last?.icao24) onFocus?.(last.icao24);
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

  const stopLocale = onLocaleChange(() => {
    paint();
    paintModelStatus();
  });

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
    syncModelStage();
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
      last = lastDetail
        ? flightDetailModel(sources.withLocalMeta(lastDetail))
        : null;
      if (
        last &&
        (!last.registration || !last.typeCode || last.ageYears == null)
      )
        sources.ensureMeta(last.icao24);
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
        sources.clearWeatherState();
        groupFlightId = null;
        syncModelStage();
        return;
      }
      if (groupFlightId !== last.icao24) {
        groupFlightId = last.icao24;
        paintCtl.applyGroupPolicy(last);
        lightboxCtl.close();
        $('.fd-history').hidden = true;
      }
      const icao = last.originDetail?.icao;
      if (icao && icao !== sources.state.weatherKey) {
        sources.state.weatherKey = icao;
        sources.state.weather = null;
        sources.state.forecast = null;
        sources.state.forecastKey = null;
        sources.fetchMetar(icao);
      }
      sources.fetchForecast(icao, last.originDetail?.open);
      const destIcao = last.destinationDetail?.icao || null;
      if (destIcao && destIcao !== sources.state.destWeatherKey) {
        sources.state.destWeatherKey = destIcao;
        sources.state.destWeather = null;
        sources.state.destTaf = null;
        sources.state.destForecast = null;
        sources.state.destForecastKey = null;
        sources.fetchDestMetar(destIcao);
        sources.fetchTaf(destIcao);
      }
      sources.fetchDestForecast(destIcao, last.destinationDetail?.open);
      sources.ensureAirports();
      paint();
      if (expanded && skeletonIcao !== last.icao24) {
        lockRowHeights();
        armSkeleton();
      }
      syncModelStage();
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
      modelStage?.dispose();
      root.remove();
    },
  };
}

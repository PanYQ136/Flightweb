import flightsLayer from './flightsLayer.js';
import { t } from '../i18n/index.js';
import { configureSourceClassification } from '../adapter/flights/classification.js';
import {
  createSourceFor,
  selectInitialFeed,
} from '../adapter/flights/sourceFactory.js';
import { createLifecycleScope } from '../layers/flights/lifecycleScope.js';
import { createStatusBar } from '../ui/statusBar.js';
import { createLazyFlightDetailCard } from './lazyFlightDetailCard.js';
import { isFatalStatus } from './failurePolicy.js';
import { createAppReadout } from './createFlightsApp/readout.js';
import { createAppPolling } from './createFlightsApp/polling.js';
import { createAppSwitching } from './createFlightsApp/switching.js';
import { installAppPageLifecycle } from './createFlightsApp/lifecycle.js';

export { isFatalStatus };

/** Upstream snapshot cadence. This is a contract, not a tuning knob. */
export const REFRESH_MS = 30_000;

/**
 * Consecutive live failures before showing the fallback banner. Deterministic
 * failures (proxy missing/CORS/offline) are fatal on the first attempt; only
 * HTTP-status edge errors get the second chance.
 */
export const FALLBACK_STREAK = 2;

const DEFAULT_CLASSIFICATION = configureSourceClassification;

function readInitialMode() {
  const params = new URLSearchParams(globalThis.location?.search || '');
  const raw = params.get('demo');
  if (raw == null || raw === '0' || raw === 'false') {
    return {
      mode: 'live',
      count: null,
      showcase: false,
      showcaseLivery: false,
    };
  }
  const count = Number.parseInt(raw, 10);
  return {
    mode: 'demo',
    count: Number.isFinite(count) && count > 1 ? count : null,
    showcase: params.get('showcase') === '1',
    showcaseLivery: params.get('livery') === '1',
  };
}

/**
 * ?verify=1 只在回环地址上开放：验收脚本（scripts/verify-*.mjs）跑在本机的
 * vite preview（127.0.0.1:4301，生产构建）或 server.mjs 上，需要一个显式开关
 * 暴露 window.__flightsApp / __viewer / __flights / __flightsDebug；公网部署带上
 * 同一参数不应把调试句柄交给任何访客。
 */
function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  );
}

export function isVerifyMode() {
  if (import.meta.env?.DEV) return true;
  if (!globalThis.location?.search?.includes('verify=1')) return false;
  return isLoopbackHostname(globalThis.location?.hostname);
}

export { isLoopbackHostname };

/**
 * Compose the browser-facing flights application.
 *
 * Main owns one Viewer and this app owns polling, live/demo switching, status
 * DOM and page lifecycle. The legacy flights layer is injected so query shape
 * and rendering stay unchanged while the app boundary is extracted.
 *
 * E-3：本文件是薄门面；读数接线 / 轮询管线 / 模式与源切换 / 页面生命周期
 * 拆在 createFlightsApp/ 子目录。各模块共享一个 ctx 状态对象（原闭包变量的
 * 机械等价物），导出 API 与行为不变。
 */
export function createFlightsApp({
  viewer,
  flights = flightsLayer,
  createSource = createSourceFor,
  configureClassification = DEFAULT_CLASSIFICATION,
  statusBar = createStatusBar(),
  refreshMs = REFRESH_MS,
  fallbackStreak = FALLBACK_STREAK,
  verifyMode = isVerifyMode(),
  // R8：剖面曲线数据源（main 注入已缓存航迹的 series；折叠态零请求）。
  getProfileSeries = null,
  onLayerDestroy = null,
  onModeChange = null,
} = {}) {
  if (!viewer) throw new TypeError('A Cesium viewer is required');
  if (!flights) throw new TypeError('A flights layer is required');

  const pageLifecycle = createLifecycleScope();
  // R5：分层详情卡（零定时器；更新只走 renderReadout 的既有驱动点）。
  // 行动行只注入“相机聚焦 / 机场面板”两个副作用入口，卡片本身保持展示层。
  const detailCard = createLazyFlightDetailCard(
    {
      getProfileSeries,
      getMode: () => ctx.mode,
      onFocus:
        typeof flights.refocusTrackedById === 'function'
          ? (icao) => flights.refocusTrackedById(icao, { origin: 'user' })
          : null,
      onAirport: (code) => globalThis.__variflight?.airport?.(code),
      onReplay: (icao) => globalThis.__variflight?.replay?.(icao, 24),
      onSelect: (icao) =>
        flights.trackById?.(icao, { origin: 'user' }) ?? false,
    },
    { preload: Boolean(verifyMode) },
  );
  pageLifecycle.add(() => detailCard.dispose());
  // 验收专用：允许脚本直接投喂合成描述符，验证详情卡纯展示分支（不触达数据层）。
  if (verifyMode) {
    globalThis.__flightDetailCard = detailCard;
    globalThis.__flightDetailCardReady = detailCard.whenReady().then((inst) => {
      if (!inst)
        throw new Error('[verifyMode] flightDetailCard failed to load');
      return inst;
    });
  }
  // R6：详情卡的三态「重试」只发事件，由这里转成数据层的重新排队，
  // 卡片不需要持有 flights 实例（保持 presentation 层无副作用依赖）。
  const onDetailRetry = (event) => {
    const icao = event?.detail?.icao24;
    if (icao) flights.retryDetail?.(icao);
  };
  globalThis.document?.addEventListener('gev:detail-retry', onDetailRetry);
  pageLifecycle.add(() =>
    globalThis.document?.removeEventListener('gev:detail-retry', onDetailRetry),
  );
  const initial = readInitialMode();
  // Shared Follow link (?sel=<icao24>). Resolved only after the first accepted
  // pump so the restore never races an empty snapshot (A7 / H2.8.11).
  const sharedFollowId = new URLSearchParams(
    globalThis.location?.search || '',
  ).get('sel');
  // 共享状态容器：原闭包变量逐一映射为 ctx 字段，读写语义不变。
  const ctx = {
    controller: new AbortController(),
    mode: initial.mode,
    // R1：live 侧的手动选源状态（opensky/adsblol/adsbfi）；demo 时记 'demo'。
    feed: initial.mode === 'demo' ? 'demo' : selectInitialFeed(),
    // Preserve the requested demo fleet size across live/demo transitions.
    demoCount: initial.count,
    initialized: false,
    initPromise: null,
    timer: null,
    switching: false,
    failureStreak: 0,
    startPromise: null,
    resumePumpInFlight: false,
    realtime: null,
    lastRealtimePumpMs: 0,
    // R5：快照过期看门狗（连续 stale 计数 / 自动换源冷却）。
    feedStaleStreak: 0,
    // R13：空包看门狗（曾有数据的基线规模 / 连续空包计数）。
    feedBaselineCount: 0,
    feedEmptyStreak: 0,
    // R15：基线作用域（源 + 覆盖 + 相机中心），跨视口不误判。
    feedBaselineKey: '',
    lastFeedFailoverAt: 0,
    onFeedStale: null,
  };

  const readout = createAppReadout({
    ctx,
    flights,
    statusBar,
    detailCard,
    pageLifecycle,
    fallbackStreak,
  });
  const polling = createAppPolling({
    ctx,
    flights,
    viewer,
    statusBar,
    refreshMs,
    pageLifecycle,
    readout,
  });
  const switching = createAppSwitching({
    ctx,
    flights,
    viewer,
    statusBar,
    createSource,
    configureClassification,
    readout,
    polling,
    onLayerDestroy,
    onModeChange,
  });
  // polling 只上报判定，换源动作由 switching 持有，避免轮询模块依赖切换器。
  ctx.onFeedStale = switching.handleStaleFeed;
  const { setReadoutError } = readout;
  const { pump, ensureTimer, startRealtime } = polling;
  const { switchMode, switchSource } = switching;

  /**
   * Resolve a shared Follow target against the first accepted snapshot. The
   * layer's resolveTrackingRestoreTarget owns the epoch/generation guards; a
   * missing or unavailable target reports an explicit readout error and never
   * clears an existing follow (the caller simply does not track).
   */
  const restoreSharedFollow = async (raw) => {
    const id = String(raw || '').trim();
    if (!id || typeof flights.resolveTrackingRestoreTarget !== 'function') {
      return;
    }
    const signal = ctx.controller.signal;
    let outcome = null;
    try {
      outcome = await flights.resolveTrackingRestoreTarget(id, {
        signal,
        origin: 'share-restore',
      });
    } catch (err) {
      // P1-10：真实抛错必须给用户反馈，不能静默 return 让分享恢复"看起来成功"。
      if (!signal.aborted && !pageLifecycle.disposed) {
        setReadoutError(
          t('Share follow restore failed: {reason}', {
            reason: err?.message || t('live source unavailable'),
          }),
        );
      }
      outcome = null;
    }
    if (signal.aborted || pageLifecycle.disposed) return;
    if (
      !outcome ||
      outcome.status === 'found' ||
      outcome.status === 'cancelled'
    )
      return;
    const reason =
      outcome.status === 'missing'
        ? t('target not in current snapshot')
        : t('live source unavailable');
    setReadoutError(t('Share follow restore failed: {reason}', { reason }));
  };

  const start = () => {
    if (ctx.startPromise) return ctx.startPromise;
    ctx.startPromise = (async () => {
      if (verifyMode) {
        window.__viewer = viewer;
        window.__flights = flights;
      }
      readout.bindAwareness();
      installAppPageLifecycle({
        ctx,
        flights,
        viewer,
        statusBar,
        detailCard,
        pageLifecycle,
        readout,
        polling,
        switching,
        onLayerDestroy,
      });

      const initialSource = createSource(ctx.mode, {
        count: initial.count,
        feed: ctx.feed,
        showcase: initial.showcase === true,
        showcaseLivery: initial.showcaseLivery === true,
      });
      flights.setSource(initialSource);
      configureClassification(ctx.mode, initialSource);

      await pump(ctx.controller.signal);
      ensureTimer();
      startRealtime();
      if (sharedFollowId) await restoreSharedFollow(sharedFollowId);

      if (verifyMode) {
        // Presentation-host probe for the interaction harness: the tracked
        // card is published by trackedReadout into the world-overlay host.
        // Dynamic import keeps Cesium out of the node unit-test graph.
        const { getActiveTrackedReadoutId } =
          await import('../view/trackedReadout.js');
        window.__flightsDebug = {
          get mode() {
            return ctx.mode;
          },
          get switching() {
            return ctx.switching;
          },
          switchTo: (next) => switchMode(next),
          switchFeed: (next) => switchSource(next),
          get feed() {
            return ctx.mode === 'demo' ? 'demo' : ctx.feed;
          },
          bannerVisible: () => statusBar.bannerVisible(),
          trackedReadoutId: () => getActiveTrackedReadoutId(),
        };
      }
    })();
    return ctx.startPromise;
  };

  return {
    start,
    switchTo: (next) => switchMode(next),
    switchFeed: (next) => switchSource(next),
    get mode() {
      return ctx.mode;
    },
    get feed() {
      return ctx.mode === 'demo' ? 'demo' : ctx.feed;
    },
    get switching() {
      return ctx.switching;
    },
    destroy: () => pageLifecycle.dispose(),
  };
}

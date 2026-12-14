/**
 * E-3：createFlightsApp 轮询/实时管线（纯结构提取，零行为改动）。
 * pump 的接纳语义、定时器单一所有权与 realtime 节流均与原实现逐位一致；
 * 原闭包变量改经共享 ctx 对象读写。
 */
import { t } from '../../i18n/index.js';
import {
  assessFeedFreshness,
  assessFeedVolume,
} from '../../state/feedFreshness.js';
import { ensureTimerOnce } from '../ensureTimer.js';
import { createRealtimeClient, shouldUseRealtime } from '../realtimeClient.js';

export function createAppPolling({
  ctx,
  flights,
  viewer,
  statusBar,
  refreshMs,
  pageLifecycle,
  readout,
}) {
  const { setReadoutError, renderReadout, liveFailureReason, fallbackText } =
    readout;

  const stopTimer = () => {
    if (ctx.timer != null) {
      clearInterval(ctx.timer);
      ctx.timer = null;
    }
  };

  /** Coalesce initialization so a pageshow during the first init never calls init() twice.
   *  P3-16 备案：与 P1-8（init 幂等）/ P2-12（setSource 重建 lifetime）的重叠窗口
   *  已由这两处闭合——initPromise 失败后 initialized 仍为 false，重试走幂等 init。 */
  const ensureLayerInitialized = async () => {
    if (ctx.initialized) return;
    if (!ctx.initPromise) {
      ctx.initPromise = (async () => {
        await flights.init(viewer);
        flights.enable?.(viewer);
        ctx.initialized = true;
      })();
    }
    try {
      await ctx.initPromise;
    } finally {
      ctx.initPromise = null;
    }
  };

  const runPump = async (
    signal = ctx.controller.signal,
    { force = false } = {},
  ) => {
    // P1-9：pump 返回"本拍是否真正接纳了快照"，供恢复/切换路径判定成败，
    // 不再把吞掉的异常当成功。
    if (ctx.switching) return false;
    try {
      if (!ctx.initialized) {
        await ensureLayerInitialized();
      }
      await flights.update(viewer, { signal, force });
    } catch (error) {
      if (signal.aborted) return false;
      setReadoutError(error?.message || t('Fetch failed'));
      if (ctx.mode === 'live') {
        statusBar.showBanner(fallbackText(error?.message || t('Fetch failed')));
      }
      return false;
    }
    if (signal.aborted) return false;
    renderReadout({ clearError: true });
    if (ctx.mode !== 'live') return true;
    const stats = flights.getStats?.() ?? {};
    // R5：过期看门狗。HTTP 200 但快照时间不前进（上游缓存冻结）时，连续两拍
    // 判定 stale 就交给宿主换源；健康时清零，避免一次抖动触发切换。
    const freshness = assessFeedFreshness(
      stats.lastUpdate,
      Date.now(),
      ctx.feedStaleStreak,
    );
    ctx.feedStaleStreak = freshness.staleStreak;
    if (freshness.shouldFailover) {
      ctx.feedStaleStreak = 0;
      void ctx.onFeedStale?.(freshness, { reason: 'stale' });
    } else {
      // R13：时间新鲜但内容为空。只在之前有过飞机时累计，连续两拍才换源。
      const volume = assessFeedVolume(
        stats.count,
        ctx.feedBaselineCount,
        ctx.feedEmptyStreak,
      );
      ctx.feedEmptyStreak = volume.emptyStreak;
      ctx.feedBaselineCount = volume.baseline ?? ctx.feedBaselineCount;
      if (volume.shouldFailover) {
        ctx.feedEmptyStreak = 0;
        void ctx.onFeedStale?.(volume, { reason: 'empty' });
      }
    }
    if (!stats.error) {
      ctx.failureStreak = 0;
      statusBar.hideBanner();
      return true;
    }
    const reason = liveFailureReason(stats);
    if (reason) statusBar.showBanner(fallbackText(reason));
    return !reason;
  };

  /**
   * #4：单飞合并。实机测到 /api/flights 相邻请求间隔出现 0 ms 与 766 ms ——
   * 30 s 定时器 pump 与 socket 通知 pump 会在同一时刻各发一趟，两趟都打上游。
   *
   * 只对「同一个 AbortController 的 signal」合并：pageshow 恢复路径会先 abort
   * 旧 controller 再换新的一趟（见 lifecycle.js 的 resumePumpInFlight 注释），
   * 那种情况下复用旧 promise 会把已中止的结果交给新调用方，语义就错了。
   */
  let inFlight = null;
  const pump = (signal = ctx.controller.signal, options = {}) => {
    if (ctx.switching) return Promise.resolve(false);
    if (inFlight && inFlight.signal === signal) return inFlight.promise;
    const promise = runPump(signal, options).finally(() => {
      if (inFlight && inFlight.promise === promise) inFlight = null;
    });
    inFlight = { signal, promise };
    return promise;
  };

  /**
   * Single owner for the poll interval. Every start/resume path goes through
   * here so a second setInterval can never orphan the first handle.
   */
  const ensureTimer = () => {
    ctx.timer = ensureTimerOnce({
      controller: ctx.controller,
      timer: ctx.timer,
      pump: () => pump(ctx.controller.signal),
      refreshMs,
      allowed: !pageLifecycle.disposed,
    });
  };

  /**
   * R13：socket.io 实时加速。收到通知只触发既有 pump（同一取数/渲染管线），
   * 与轮询共用 5 s 节流防止并发重复刷新。socket 不可用时零行为变化。
   */
  const REALTIME_MIN_GAP_MS = 5000;
  const startRealtime = () => {
    if (ctx.realtime || !shouldUseRealtime({ mode: ctx.mode })) return;
    ctx.realtime = createRealtimeClient({
      onSnapshot: () => {
        if (pageLifecycle.disposed || ctx.switching || ctx.mode !== 'live')
          return;
        const now = Date.now();
        if (now - ctx.lastRealtimePumpMs < REALTIME_MIN_GAP_MS) return;
        ctx.lastRealtimePumpMs = now;
        void pump(ctx.controller.signal);
      },
      getSource: () => (ctx.mode === 'demo' ? 'demo' : ctx.feed),
    });
  };
  const stopRealtime = () => {
    ctx.realtime?.close?.();
    ctx.realtime = null;
  };

  return {
    pump,
    ensureTimer,
    stopTimer,
    ensureLayerInitialized,
    startRealtime,
    stopRealtime,
  };
}

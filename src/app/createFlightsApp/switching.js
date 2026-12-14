/**
 * E-3 / D-14：createFlightsApp 模式/源切换（纯结构提取，零行为改动）。
 * switchMode 与 switchSource 原为同一骨架的两份拷贝（guard → 停表 → 隐藏
 * banner → startMode → 失败恢复 → finally 复位），现收口到 runSwitch：
 *   - cleanup 在 abort 判定之前执行（switchSource 的 feed 回滚即使 abort
 *     也必须发生，与原实现一致）；
 *   - recover 仅在未 abort 时执行；
 *   - finally 统一复位 switching/failureStreak 并重建定时器。
 */
import { t } from '../../i18n/index.js';
import { isFatalStatus } from '../failurePolicy.js';
import { FEED_FAILOVER_COOLDOWN_MS } from '../../state/feedFreshness.js';
import { fallbackChain } from '../../state/feedChain.js';

export function createAppSwitching({
  ctx,
  flights,
  viewer,
  statusBar,
  createSource,
  configureClassification,
  readout,
  polling,
  onLayerDestroy = null,
  onModeChange = null,
}) {
  const { setReadoutError, renderReadout } = readout;
  const { stopTimer, ensureTimer, startRealtime, stopRealtime } = polling;

  /**
   * Rebuild the whole layer when changing source. This is the only path that
   * releases billboards/models/rAF/timers/position history together.
   */
  const startMode = async (next, count = null) => {
    const source = createSource(next, { count, feed: ctx.feed });
    const previous = ctx.mode;
    // Align app intent with the source that is about to be installed before
    // destroy: an abort during init/update must not leave the layer on `next`
    // while app.mode still points at `previous`.
    ctx.mode = next;
    // 模式一确定就通知宿主：离开 demo 时先拆演示面板，避免它的 preUpdate /
    // 相机跟随跨进 live 初始化；进入 demo 时只挂一个默认折叠的空面板。
    if (next === 'demo') stopRealtime?.();
    try {
      onModeChange?.(next);
      onLayerDestroy?.();
      flights.destroy?.(viewer);
      ctx.initialized = false;
      ctx.initPromise = null;
      flights.setSource(source);
      configureClassification(next, source);
      await flights.init(viewer);
      // init() has installed the layer even if the page is hidden immediately
      // afterwards. Mark it before the abort check so a later pump never calls
      // the non-idempotent init() again.
      ctx.initialized = true;
      flights.enable?.(viewer);
      if (ctx.controller.signal.aborted) return false;
      await flights.update(viewer, { signal: ctx.controller.signal });
      if (ctx.controller.signal.aborted) return false;
      const stats = flights.getStats?.() ?? {};
      if (stats.error && isFatalStatus(stats.status))
        throw new Error(stats.error);
      if (!(stats.count > 0))
        throw new Error(t('{source}: no data', { source: next }));
      ctx.failureStreak = 0;
      renderReadout({ clearError: true });
      if (next === 'live') {
        if (ctx.realtime) ctx.realtime.resubscribe?.();
        else startRealtime?.();
      }
      return true;
    } catch (error) {
      if (!ctx.controller.signal.aborted) {
        ctx.mode = previous;
        onModeChange?.(previous);
      }
      throw error;
    }
  };

  const recoverTo = async (target, error) => {
    const failureText = error?.message || t('Switch failed');
    try {
      const recovered = await startMode(
        target,
        target === 'demo' ? ctx.demoCount : null,
      );
      if (!recovered) {
        if (ctx.controller.signal.aborted) return;
        setReadoutError(failureText);
        statusBar.showBanner({
          key: 'Data unavailable ({reason})',
          params: { reason: failureText },
        });
        return;
      }
      statusBar.showBanner(
        target === 'demo'
          ? {
              key: 'Live data unavailable ({reason}) · back on offline demo, click to retry live',
              params: { reason: failureText },
            }
          : {
              key: 'Switch failed ({reason}) · kept current live feed',
              params: { reason: failureText },
            },
      );
    } catch {
      if (ctx.controller.signal.aborted) return;
      setReadoutError(failureText);
      statusBar.showBanner({
        key: 'Data unavailable ({reason})',
        params: { reason: failureText },
      });
    }
  };

  /** D-14：两个切换入口的公共骨架（状态清理 → 切换 → 失败恢复 → 通知复位）。 */
  const runSwitch = async ({ run, cleanup, recover }) => {
    ctx.switching = true;
    stopTimer();
    statusBar.hideBanner();
    try {
      return await run();
    } catch (error) {
      cleanup?.(error);
      if (ctx.controller.signal.aborted) return false;
      await recover(error);
      return false;
    } finally {
      ctx.switching = false;
      ctx.failureStreak = 0;
      // R14：换源/切模式后看门狗状态不能串台。旧源的 stale/empty 计数或
      // 高基线带进新源，会让新源首拍就误判并二次切走。
      ctx.feedStaleStreak = 0;
      ctx.feedEmptyStreak = 0;
      ctx.feedBaselineCount = 0;
      ctx.feedBaselineKey = '';
      ensureTimer();
    }
  };

  const switchMode = async (next) => {
    if (ctx.switching || next === ctx.mode) return false;
    const previous = ctx.mode;
    return runSwitch({
      run: () => startMode(next, next === 'demo' ? ctx.demoCount : null),
      recover: (error) => recoverTo(previous, error),
    });
  };

  const toggleMode = () => switchMode(ctx.mode === 'demo' ? 'live' : 'demo');

  /**
   * R1：四源手动切换。与 switchMode 共用 runSwitch 骨架，但允许 live→live
   * 换 feed；跟随目标跨源保留：新快照仍含该 icao24 则重跟，不含则走既有显式
   * 失败语义（resolveTrackingRestoreTarget 报 readout 错误）。
   */
  const switchSource = async (nextFeed) => {
    const currentFeed = ctx.mode === 'demo' ? 'demo' : ctx.feed;
    if (ctx.switching || nextFeed === currentFeed) return false;
    const prevTracked = flights.getTrackedInfo?.()?.icao24 || null;
    const previousMode = ctx.mode;
    const previousFeed = ctx.feed;
    return runSwitch({
      run: async () => {
        if (nextFeed !== 'demo') ctx.feed = nextFeed;
        const ok = await startMode(
          nextFeed === 'demo' ? 'demo' : 'live',
          nextFeed === 'demo' ? ctx.demoCount : null,
        );
        if (!ok) return false;
        if (nextFeed === 'demo') ctx.feed = 'demo';
        if (prevTracked && !flights.getTrackedInfo?.()) {
          const signal = ctx.controller.signal;
          await flights
            .resolveTrackingRestoreTarget?.(prevTracked, {
              signal,
              origin: 'source-switch',
            })
            ?.catch?.(() => {});
          if (signal.aborted) return false;
          renderReadout();
        }
        return true;
      },
      // feed 回滚必须先于 abort 判定（原 switchSource catch 的第一句）。
      cleanup: () => {
        ctx.feed = previousFeed;
      },
      recover: (error) => recoverTo(previousMode, error),
    });
  };

  /**
   * R5：快照过期后的自动换源。只由 polling 的连续 stale 判定调用；同一源
   * 一次切换失败后由冷却时间兜底，避免每个 30 s 拍都重建图层。
   */
  const handleStaleFeed = async (freshness, { reason = 'stale' } = {}) => {
    if (ctx.mode !== 'live' || ctx.switching) return false;
    const now = Date.now();
    if (now - (ctx.lastFeedFailoverAt || 0) < FEED_FAILOVER_COOLDOWN_MS)
      return false;
    const current = ctx.feed;
    const next = fallbackChain(current)[0];
    if (!next || next === current) return false;
    ctx.lastFeedFailoverAt = now;
    const minutes = Math.max(1, Math.round((freshness?.ageMs || 0) / 60_000));
    console.warn(
      `[Data:Flights] ${current} snapshot ${reason}; failing over to ${next}`,
    );
    const ok = await switchSource(next);
    if (!ok) return false;
    if (reason === 'empty') {
      statusBar.showBanner({
        key: 'Live feed returned no aircraft · switched to {source}',
        params: { source: next },
      });
    } else {
      statusBar.showBanner({
        key: 'Live feed expired ({minutes} min old) · switched to {source}',
        params: { minutes, source: next },
      });
    }
    return true;
  };

  return { switchMode, switchSource, toggleMode, handleStaleFeed };
}

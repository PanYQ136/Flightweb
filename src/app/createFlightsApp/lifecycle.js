/**
 * E-3：createFlightsApp 页面生命周期接线（纯结构提取，零行为改动）。
 * BFCache 挂起/恢复、sourceMenu、相机 moveEnd 与 dispose 顺序均与原实现一致。
 */
import { createSourceMenu } from '../../ui/sourceMenu.js';

export function installAppPageLifecycle({
  ctx,
  flights,
  viewer,
  statusBar,
  detailCard,
  pageLifecycle,
  readout,
  polling,
  switching,
  onLayerDestroy = null,
}) {
  const { renderReadout } = readout;
  const { pump, ensureTimer, stopTimer, startRealtime, stopRealtime } = polling;
  const { switchSource, toggleMode } = switching;

  pageLifecycle.add(stopTimer);
  pageLifecycle.add(stopRealtime);
  pageLifecycle.add(() => ctx.controller.abort());
  pageLifecycle.add(() => onLayerDestroy?.());
  pageLifecycle.add(() => flights.destroy?.(viewer));
  const sourceMenu = createSourceMenu({
    anchor: globalThis.document?.querySelector?.('#source-chip') ?? null,
    current: () => (ctx.mode === 'demo' ? 'demo' : ctx.feed),
    onSelect: (id) => void switchSource(id),
  });
  pageLifecycle.add(() => sourceMenu.dispose());
  // R4：相机停稳即刷新徽标/读数（事件驱动，不新增定时器）。
  const removeMoveEnd = viewer.camera?.moveEnd?.addEventListener?.(() =>
    renderReadout(),
  );
  if (removeMoveEnd) pageLifecycle.add(removeMoveEnd);
  detailCard.setOnClose(() => flights.stopTracking?.({ origin: 'user' }));
  pageLifecycle.add(statusBar.onChipClick(() => sourceMenu.toggle()));
  pageLifecycle.add(statusBar.onBannerClick(() => void toggleMode()));
  pageLifecycle.add(() => statusBar.dispose?.());

  const onPageHide = (event) => {
    // BFCache: keep viewer/layer alive; abort in-flight work and resume on
    // pageshow. A real unload still runs the full disposable scope.
    if (event.persisted) {
      ctx.resumePumpInFlight = false;
      stopTimer();
      stopRealtime();
      ctx.controller.abort();
      // P1-6：BFCache 期间 enrichment 的 fetch/dripTimer 不得写冻结场景。
      flights.suspend?.();
      return;
    }
    pageLifecycle.dispose();
  };

  const onPageShow = (event) => {
    if (!event.persisted || pageLifecycle.disposed) return;
    // pageshow can fire twice for one persisted page. A second concurrent
    // pump would duplicate updates and abort the first one, so gate the whole
    // resume sequence independently of the timer handle.
    if (ctx.resumePumpInFlight) return;
    ctx.resumePumpInFlight = true;
    flights.resume?.();
    ctx.controller.abort();
    ctx.controller = new AbortController();
    const resumedSignal = ctx.controller.signal;
    void pump(resumedSignal, { force: true }).finally(() => {
      // app.destroy() / 非 persisted pagehide 可能在 pump 期间已完成销毁；
      // 此时定时器与实时 socket 都不允许被 finally 重新拉起来。
      if (pageLifecycle.disposed) return;
      ctx.resumePumpInFlight = false;
      ensureTimer();
      startRealtime();
    });
  };

  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  pageLifecycle.add(() => window.removeEventListener('pagehide', onPageHide));
  pageLifecycle.add(() => window.removeEventListener('pageshow', onPageShow));
}

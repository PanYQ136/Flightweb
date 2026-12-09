/**
 * E-3：createFlightsApp 读数/状态栏接线（纯结构提取，零行为改动）。
 * 原闭包变量 mode/feed/failureStreak 改经共享 ctx 对象读写，语义不变。
 */
import { t } from '../../i18n/index.js';
import { isDegraded } from '../../state/feedChain.js';
import { isFatalStatus } from '../failurePolicy.js';

export function createAppReadout({
  ctx,
  flights,
  statusBar,
  detailCard,
  pageLifecycle,
  fallbackStreak,
}) {
  const setReadoutError = (message) => {
    if (typeof statusBar.setError === 'function') {
      statusBar.setError(message || t('Fetch failed'));
      return;
    }
    statusBar.setField('source', message || t('Fetch failed'));
    statusBar.setState('error');
  };

  const renderReadout = ({ clearError = false } = {}) => {
    if (clearError) statusBar.clearError?.();
    const stats = flights.getStats?.() ?? {};
    const subject = flights.getTrackedSubject?.() ?? null;
    // R1：降级口径在 app 侧比较所选/实际（与服务端 X-Flight-* 同语义）。
    statusBar.render(
      {
        ...stats,
        requestedSource: ctx.mode === 'demo' ? 'demo' : ctx.feed,
        degraded: ctx.mode !== 'demo' && isDegraded(ctx.feed, stats.source),
        view3d: flights.getView3dState?.() ?? null,
      },
      subject,
    );
    detailCard.update(flights.getTrackedDetail?.() ?? null);
  };

  /**
   * Follow state is broadcast by the layer (gev:awareness-*), so the status bar
   * updates immediately after a click instead of waiting for the next poll.
   * R6: enrichment completion gets its own event so the detail card drops
   * 「加载中」 as soon as the data lands, without adding a timer.
   */
  const bindAwareness = () => {
    const refresh = () => renderReadout();
    for (const type of [
      'gev:awareness-subject-selected',
      'gev:awareness-subject-cleared',
      'gev:entity-selection-cleared',
      'gev:detail-enrichment',
    ]) {
      window.addEventListener(type, refresh);
      pageLifecycle.add(() => window.removeEventListener(type, refresh));
    }
  };

  const liveFailureReason = (stats) => {
    if (!stats?.error) return null;
    if (isFatalStatus(stats.status)) return stats.error;
    ctx.failureStreak += 1;
    return ctx.failureStreak >= fallbackStreak ? stats.error : null;
  };

  // P2-14：返回键+参数，statusBar 在 locale 切换时重译 banner。
  const fallbackText = (reason) => ({
    key: 'Live data unavailable ({reason}) · click to switch to offline demo',
    params: { reason },
  });

  return {
    setReadoutError,
    renderReadout,
    bindAwareness,
    liveFailureReason,
    fallbackText,
  };
}

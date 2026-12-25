/**
 * Native status-bar adapter.
 *
 * Keeps DOM lookup/writing out of the application composition root. It does
 * not know about Cesium, flights state or polling: the app passes a stats
 * snapshot and the tracked subject in, and binds the two click actions.
 * All user-facing text goes through i18n so a locale switch never leaves
 * Chinese residue in the bar (P1-6).
 */
import { t, formatDate, onLocaleChange } from '../i18n/index.js';
const HINT_KEY =
  'Click an aircraft to select · click again to clear · Esc stops following';

/**
 * The single source of truth for the status chip. A captured stats.error must
 * win over stale/live; demo remains demo because it is intentionally offline.
 * Kept pure so the mapping is unit-testable without a browser.
 */
export function chipState(stats = {}) {
  const demo = stats.mode === 'demo';
  const stale = !demo && Boolean(stats.stale);
  const error = !demo && Boolean(stats.error);
  if (error) {
    return {
      state: 'error',
      text: 'ERROR',
      title: t('Fetch failed · click to retry or switch source'),
      ariaLabel: t('Switch source, currently failing'),
    };
  }
  if (demo) {
    return {
      state: 'demo',
      text: 'DEMO',
      title: t('Offline demo data (not live) · click to return to live'),
      ariaLabel: t('Switch source, currently offline demo'),
    };
  }
  if (stale) {
    return {
      state: 'stale',
      text: 'STALE',
      title: t('Data expired · click to return to live'),
      ariaLabel: t('Switch source, currently stale'),
    };
  }
  return {
    state: 'live',
    text: 'LIVE',
    title: t('Live upstream data · click to switch to offline demo'),
    ariaLabel: t('Switch source, currently live'),
  };
}

/** Format a data timestamp; never fabricate freshness from the client clock. */
export function formatUpdated(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return formatDate(ms, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export function createStatusBar({ doc = globalThis.document } = {}) {
  const status = doc?.querySelector?.('#flight-status') ?? null;
  const chipNode = doc?.querySelector?.('#source-chip') ?? null;
  const banner = doc?.querySelector?.('#fallback-banner') ?? null;
  const view3dBadge = doc?.querySelector?.('#view3d-badge') ?? null;
  const hintNode = status?.querySelector?.('.hint') ?? null;
  const paintHint = () => {
    if (hintNode) hintNode.textContent = t(HINT_KEY);
  };
  paintHint();
  let errorLatch = null;
  let lastStats = {};
  let lastSubject = null;
  const field = (name) =>
    status?.querySelector?.(`[data-field="${name}"]`) ?? null;

  function setField(name, value) {
    const node = field(name);
    if (node) node.textContent = value;
  }

  function setState(state) {
    status?.setAttribute('data-state', state);
  }

  function render(stats = {}, subject = null) {
    lastStats = stats;
    lastSubject = subject;
    const errorText = stats.error || errorLatch;
    const chip = chipState({ ...stats, error: errorText });
    const errorState = chip.state === 'error';
    setField(
      'source',
      errorState
        ? errorText || t('Fetch failed')
        : stats.degraded
          ? `${stats.source || '—'}${t(' (degraded)')}`
          : stats.source || '—',
    );
    setField(
      'count',
      errorState
        ? '0'
        : Number.isFinite(stats.count)
          ? String(stats.count)
          : '0',
    );
    const demo = stats.mode === 'demo';
    setField(
      'freshness',
      demo
        ? t('Offline demo')
        : errorState
          ? '—'
          : chip.state === 'stale'
            ? t('STALE')
            : t('Current'),
    );
    setField(
      'tracked',
      errorState
        ? t('Not tracked')
        : subject?.callsign?.trim() ||
            subject?.icao24 ||
            subject?.id ||
            t('Not tracked'),
    );
    setField(
      'updated',
      demo
        ? t('Offline demo')
        : errorState
          ? '—'
          : formatUpdated(stats.lastUpdate),
    );
    // §5.15: demo must never masquerade as LIVE; CSS owns the three states.
    setState(chip.state);
    // R4：视野 3D 徽标（fixed 定位，不占状态栏 layout 断言高度）。
    if (view3dBadge) view3dBadge.hidden = !stats.view3d?.active;

    if (chipNode) {
      // R1：降级时 chip 加 ↓ 标记；title/aria 报实际生效源，菜单入口不变。
      chipNode.textContent = chip.text + (stats.degraded ? '↓' : '');
      chipNode.dataset.mode = chip.state;
      chipNode.dataset.feed = String(stats.requestedSource || '');
      chipNode.dataset.degraded = stats.degraded ? '1' : '0';
      chipNode.title = stats.degraded
        ? t('Degraded to {source} · click to change source', {
            source: stats.source || '—',
          })
        : chip.title;
      chipNode.setAttribute(
        'aria-label',
        stats.degraded
          ? t('Degraded to {source} · click to change source', {
              source: stats.source || '—',
            })
          : chip.ariaLabel,
      );
    }
  }

  /** Keep a failed read latched until a real successful update clears it. */
  function clearError() {
    errorLatch = null;
  }

  // A locale switch must re-word the bar immediately, not at the next poll.
  const stopLocaleListener = onLocaleChange(() => {
    render(lastStats, lastSubject);
    paintBanner();
    paintHint();
  });

  // P2-14：banner 存"键+参数"而非成品字符串，locale 切换时重译；
  // 文本未变不重赋 textContent，避免 role=alert 每 30s 重复播报。
  let bannerSpec = null;
  function paintBanner() {
    if (!banner || !bannerSpec) return;
    const next = bannerSpec.key
      ? t(bannerSpec.key, bannerSpec.params || {})
      : String(bannerSpec.raw ?? '');
    if (!banner.hidden && banner.textContent === next) return;
    banner.textContent = next;
    banner.hidden = false;
  }

  function showBanner(text) {
    if (!banner) return;
    bannerSpec =
      text && typeof text === 'object' && text.key
        ? { key: text.key, params: text.params || {} }
        : { raw: String(text ?? '') };
    paintBanner();
  }

  function hideBanner() {
    bannerSpec = null;
    if (banner) banner.hidden = true;
  }

  /** Keep source/state/chip in one error state until the next successful render. */
  function setError(message) {
    errorLatch = message || t('Fetch failed');
    setField('source', errorLatch);
    setField('freshness', '—');
    setField('updated', '—');
    setField('count', '0');
    setField('tracked', t('Not tracked'));
    setState('error');
    if (chipNode) {
      chipNode.textContent = 'ERROR';
      chipNode.dataset.mode = 'error';
      chipNode.title = t('Fetch failed · click to retry or switch source');
      chipNode.setAttribute(
        'aria-label',
        t('Switch source, currently failing'),
      );
    }
  }

  function onChipClick(handler) {
    if (!chipNode || typeof handler !== 'function') return () => {};
    const listener = () => handler();
    chipNode.addEventListener('click', listener);
    return () => chipNode.removeEventListener('click', listener);
  }

  function onBannerClick(handler) {
    if (!banner || typeof handler !== 'function') return () => {};
    const listener = () => handler();
    banner.addEventListener('click', listener);
    return () => banner.removeEventListener('click', listener);
  }

  return {
    render,
    setField,
    setState,
    setError,
    clearError,
    showBanner,
    hideBanner,
    onChipClick,
    onBannerClick,
    bannerVisible: () => Boolean(banner && !banner.hidden),
    dispose: stopLocaleListener,
  };
}

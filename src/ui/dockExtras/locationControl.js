/**
 * 设置面板「重新定位 / 自动定位」控制器（从 dockExtras/events.js 提取）。
 * 复用浏览器 Geolocation，不新增定时器；dispose 后忽略晚到的定位结果。
 */
import { locateDevice } from '../../compat/legacyCapabilities.js';

export function createLocationControl({
  viewer,
  locateBtn,
  notify,
  t,
  setStatus,
  updateStatus,
}) {
  let locating = false;
  let locationAttempted = false;
  let disposed = false;

  const requestLocation = async ({ force = false } = {}) => {
    if (locating || disposed) return;
    locating = true;
    locationAttempted = true;
    if (locateBtn) locateBtn.disabled = true;
    setStatus(t('Locating…'));
    try {
      const pos = await locateDevice({
        timeoutMs: 8000,
        // 「重新定位」必须绕过浏览器缓存；启动/首次打开可复用近期定位，
        // 但上限压到 1 分钟，避免跨城/跨境后沿用旧位置。
        maximumAgeMs: force ? 0 : 60_000,
        enableHighAccuracy: force,
      });
      if (disposed) return;
      viewer?.__setUserLocation?.(pos);
      notify(t('Location updated'));
    } catch (err) {
      if (disposed) return;
      viewer?.__setUserLocation?.(null);
      const code = err?.code;
      notify(
        code === 1
          ? t('Location permission denied')
          : code === 3
            ? t('Location timed out')
            : code === 2
              ? t('Location unavailable')
              : /geolocation-unavailable/.test(String(err?.message || ''))
                ? t('Location unsupported')
                : t('Location failed'),
      );
    } finally {
      locating = false;
      if (!disposed) {
        if (locateBtn) locateBtn.disabled = false;
        updateStatus();
      }
    }
  };

  return {
    requestLocation,
    wasAttempted: () => locationAttempted,
    dispose() {
      disposed = true;
    },
  };
}

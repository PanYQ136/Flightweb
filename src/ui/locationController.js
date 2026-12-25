/**
 * 统一设备定位控制器（单飞 + 结果广播）。
 *
 * 地图控件（#mc-locate）与设置页自动定位共用同一个实例，避免并发触发
 * 两次 Geolocation 请求或互相覆盖状态；定位成功/失败统一写入
 * viewer.__setUserLocation，订阅方只负责更新各自的 UI 文案。
 * 不新增定时器；dispose 后忽略晚到的定位结果。
 */
import { locateDevice } from '../compat/legacyCapabilities.js';

/** 将定位失败归一化为用户可读文案（t 为当前语言函数）。 */
export function locationErrorMessage(err, t) {
  const code = err?.code;
  if (code === 1) return t('Location permission denied');
  if (code === 3) return t('Location timed out');
  if (code === 2) return t('Location unavailable');
  if (/geolocation-unavailable/.test(String(err?.message || '')))
    return t('Location unsupported');
  return t('Location failed');
}

export function createLocationController({ viewer }) {
  let inflight = null;
  let locating = false;
  let attempted = false;
  let disposed = false;
  const listeners = new Set();

  const snapshot = () => ({ locating, attempted });
  const emit = () => {
    for (const fn of listeners) {
      try {
        fn(snapshot());
      } catch {
        /* 订阅方异常不得影响定位主流程 */
      }
    }
  };

  const locate = ({ force = false } = {}) => {
    if (disposed) return Promise.resolve({ ok: false, cancelled: true });
    if (inflight) return inflight;
    attempted = true;
    locating = true;
    emit();
    inflight = (async () => {
      try {
        const pos = await locateDevice({
          timeoutMs: 8000,
          // 手动定位必须绕过浏览器缓存；自动定位可复用近期结果，但上限
          // 压到 1 分钟，避免跨城/跨境后沿用旧位置。
          maximumAgeMs: force ? 0 : 60_000,
          enableHighAccuracy: force,
        });
        if (disposed) return { ok: false, cancelled: true };
        viewer?.__setUserLocation?.(pos);
        return { ok: true, pos };
      } catch (err) {
        if (disposed) return { ok: false, cancelled: true };
        viewer?.__setUserLocation?.(null);
        return { ok: false, error: err, code: err?.code };
      } finally {
        inflight = null;
        locating = false;
        emit();
      }
    })();
    return inflight;
  };

  return {
    locate,
    isLocating: () => locating,
    wasAttempted: () => attempted,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}

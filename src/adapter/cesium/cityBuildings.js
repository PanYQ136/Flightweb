import { governorRequestRender } from '../../renderGovernor.js';
import {
  buildingsTierRequestOptions,
  getBuildingsTier,
  normalizeBuildingsTier,
} from '../../quality/buildingsBudget.js';

export const REEARTH_BUILDINGS_URL =
  'https://buildings.reearth.land/tileset.json';

export const BUILDINGS_CREDIT_TEXT =
  'Buildings: Re:Earth Buildings, OpenStreetMap contributors, Overture Maps Foundation (ODbL). Terrain: Re:Earth Terrain, Mapterhorn.';

const RETRY_COOLDOWN_MS = 60_000;

function safeDestroyTileset(viewer, tileset) {
  if (!tileset || tileset.isDestroyed()) return;
  const primitives =
    viewer && !viewer.isDestroyed?.() ? viewer.scene?.primitives : null;
  if (primitives?.contains(tileset)) {
    // PrimitiveCollection.remove 默认 destroyPrimitives=true，会代为销毁；
    // 不能再调用 tileset.destroy()，否则 Cesium 调试构建会报二次销毁错误。
    primitives.remove(tileset);
    return;
  }
  tileset.destroy();
}

/**
 * Re:Earth Buildings 全球 3D 城市叠加层控制器。
 *
 * 设计约束：
 * - 默认关闭、零首屏请求；首次开启时才懒加载；
 * - `reearth` 地形下正常显示；切到 `off` / `local` 时隐藏但保留用户开启意图，
 *   显式传 `forceInNonReearth: true` 才允许跨地形显示；
 * - 加载失败只告警并进入 60 秒冷却，不影响底图/地形；
 * - 署名写入独立元素，不碰现有 `#imagery-credit` 状态机；
 * - 地形切换与显隐变更统一走 render governor。
 *
 * @param {import('cesium').Viewer} viewer
 * @param {{
 *   url?: string,
 *   tier?: 'eco'|'balanced'|'detail',
 *   maximumScreenSpaceError?: number,
 *   cacheBytes?: number,
 *   maximumCacheOverflowBytes?: number,
 *   timeoutMs?: number,
 *   creditElement?: HTMLElement|null,
 *   fromUrl?: (url: string, options: object) => Promise<object>,
 *   requestRender?: (reason: string) => void,
 *   now?: () => number,
 * }} [options]
 */
export function createCityBuildingsController(viewer, options = {}) {
  const url = options.url || REEARTH_BUILDINGS_URL;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const { fromUrl } = options;
  if (typeof fromUrl !== 'function') {
    throw new TypeError(
      'createCityBuildingsController requires options.fromUrl',
    );
  }
  const now = options.now || Date.now;
  const creditEl =
    options.creditElement ||
    globalThis.document?.getElementById?.('buildings-credit') ||
    null;

  let tierDef = getBuildingsTier(options.tier);
  const tierOverrides = {
    maximumScreenSpaceError: options.maximumScreenSpaceError,
    cacheBytes: options.cacheBytes,
    maximumCacheOverflowBytes: options.maximumCacheOverflowBytes,
  };
  const budgetFor = (def) => ({
    maximumScreenSpaceError:
      tierOverrides.maximumScreenSpaceError ?? def.maximumScreenSpaceError,
    cacheBytes: tierOverrides.cacheBytes ?? def.cacheBytes,
    maximumCacheOverflowBytes:
      tierOverrides.maximumCacheOverflowBytes ?? def.maximumCacheOverflowBytes,
    targetFps: def.targetFps,
  });
  const requestOptionsFor = (def) => {
    const base = buildingsTierRequestOptions(def.id);
    return {
      maximumScreenSpaceError:
        tierOverrides.maximumScreenSpaceError ?? base.maximumScreenSpaceError,
      cacheBytes: tierOverrides.cacheBytes ?? base.cacheBytes,
      maximumCacheOverflowBytes:
        tierOverrides.maximumCacheOverflowBytes ??
        base.maximumCacheOverflowBytes,
    };
  };

  const state = {
    enabled: false,
    visible: false,
    blockedByTerrain: false,
    forceInNonReearth: false,
    status: 'idle', // idle | loading | ready | error | disposed
    terrainMode: viewer.__terrain?.state?.mode ?? 'reearth',
    lastError: null,
    tier: tierDef.id,
    budget: budgetFor(tierDef),
    measuredFps: null,
  };

  let tileset = null;
  let loadSeq = 0;
  let inflight = null; // { seq, promise }
  let disposed = false;
  let retryAfter = 0;
  let lastFrameAt = 0;

  const resetFpsSample = () => {
    state.measuredFps = null;
    lastFrameAt = 0;
  };

  // 仅做观测：统计 3D 建筑可见期间的实际渲染帧率，不据此改档或改分辨率。
  const sampleFrame = () => {
    if (!state.visible) {
      lastFrameAt = 0;
      return;
    }
    const at = now();
    const previous = lastFrameAt;
    lastFrameAt = at;
    if (!previous) return;
    const delta = at - previous;
    if (!(delta > 0) || delta > 5000) return;
    const instant = Math.min(1000 / delta, 240);
    state.measuredFps =
      state.measuredFps == null
        ? instant
        : state.measuredFps * 0.85 + instant * 0.15;
  };
  const removeFrameListener =
    viewer.scene?.preRender?.addEventListener?.(sampleFrame) || null;

  const requestRender =
    options.requestRender ||
    ((reason) => {
      if (!disposed && viewer && !viewer.isDestroyed?.()) {
        governorRequestRender(reason);
      }
    });

  const syncCredit = () => {
    if (!creditEl) return;
    creditEl.textContent = state.visible ? BUILDINGS_CREDIT_TEXT : '';
    creditEl.hidden = !state.visible;
  };

  const canShowOnTerrain = () =>
    state.terrainMode === 'reearth' || state.forceInNonReearth;

  const isRetryCoolingDown = () =>
    state.status === 'error' && now() < retryAfter;

  const load = async (seq) => {
    state.status = 'loading';
    requestRender('city-buildings');

    let settled = false;
    let timedOut = false;
    let timer = null;

    try {
      const rawPromise = fromUrl(url, {
        ...requestOptionsFor(tierDef),
        preloadWhenHidden: false,
      });

      // 超时只表示不再等待，底层 fromUrl 仍可能晚到 resolve；晚到结果同样要走
      // 销毁路径，同时挂空 catch 防止超时后的 reject 变成 unhandledRejection。
      const racePromise = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          timedOut = true;
          reject(new Error(`fromUrl timeout after ${timeoutMs}ms`));
        }, timeoutMs);

        rawPromise.then(
          (ts) => {
            if (
              timedOut ||
              disposed ||
              seq !== loadSeq ||
              !state.enabled ||
              viewer?.isDestroyed?.()
            ) {
              safeDestroyTileset(viewer, ts);
              // 已取消/过期的加载也要结束等待，避免 timer 悬挂到超时。
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(null);
              }
              return;
            }
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(ts);
          },
          (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          },
        );
      });

      const ts = await racePromise;
      if (
        disposed ||
        timedOut ||
        seq !== loadSeq ||
        !state.enabled ||
        viewer?.isDestroyed?.()
      ) {
        safeDestroyTileset(viewer, ts);
        return null;
      }
      ts.show = false;
      viewer.scene.primitives.add(ts);
      tileset = ts;
      state.status = 'ready';
      state.lastError = null;
      retryAfter = 0;
      return tileset;
    } catch (error) {
      if (!disposed && seq === loadSeq) {
        state.status = 'error';
        state.lastError =
          error instanceof Error ? error.message : String(error);
        retryAfter = now() + RETRY_COOLDOWN_MS;
        console.warn('[cityBuildings] load failed:', state.lastError);
      }
      return null;
    } finally {
      clearTimeout(timer);
      if (inflight?.seq === seq) inflight = null;
    }
  };

  const ensureLoaded = () => {
    if (disposed || tileset) return Promise.resolve(tileset);
    if (isRetryCoolingDown()) return Promise.resolve(null);
    if (inflight?.seq === loadSeq && state.status === 'loading') {
      return inflight.promise;
    }
    const seq = ++loadSeq;
    const promise = load(seq);
    inflight = { seq, promise };
    // 若 load 同步结束（例如 fromUrl 同步抛错），finally 先于上面赋值执行；
    // 这里再兜底清一次，避免已 settle 的 inflight 挡住 60 秒后的重试。
    void promise.then(() => {
      if (inflight?.seq === seq) inflight = null;
    });
    return promise;
  };

  const applyState = async () => {
    if (disposed) return;
    state.blockedByTerrain = state.enabled && !canShowOnTerrain();
    const wantShow =
      state.enabled && canShowOnTerrain() && !isRetryCoolingDown();

    if (wantShow && !tileset) {
      await ensureLoaded();
    }
    if (disposed) return;

    const nextVisible =
      Boolean(tileset) &&
      state.enabled &&
      canShowOnTerrain() &&
      state.status === 'ready';
    if (nextVisible !== state.visible) resetFpsSample();
    if (tileset && tileset.show !== nextVisible) {
      tileset.show = nextVisible;
    }
    state.visible = nextVisible;
    syncCredit();
    requestRender('city-buildings');
  };

  /** 更新 3D 建筑档位：已加载的 tileset 原地改预算，不重新下载。 */
  const setTier = (nextTier) => {
    if (disposed) return state;
    const normalized = normalizeBuildingsTier(nextTier);
    if (!normalized || normalized === tierDef.id) return state;
    tierDef = getBuildingsTier(normalized);
    state.tier = tierDef.id;
    state.budget = budgetFor(tierDef);
    resetFpsSample();
    if (tileset) {
      const next = requestOptionsFor(tierDef);
      tileset.maximumScreenSpaceError = next.maximumScreenSpaceError;
      tileset.cacheBytes = next.cacheBytes;
      tileset.maximumCacheOverflowBytes = next.maximumCacheOverflowBytes;
    }
    requestRender('city-buildings');
    return state;
  };

  const unsubscribeTerrain = viewer.__terrain?.subscribe?.((nextState) => {
    state.terrainMode = nextState?.mode ?? state.terrainMode;
    void applyState();
  });

  const setEnabled = async (enabled, { forceInNonReearth } = {}) => {
    state.enabled = Boolean(enabled);
    if (typeof forceInNonReearth === 'boolean') {
      state.forceInNonReearth = forceInNonReearth;
    }
    if (!state.enabled) {
      state.forceInNonReearth = false;
      // 使进行中的加载失效：晚到的 tileset 会由 seq 守卫销毁，不会加入场景。
      loadSeq += 1;
      if (!tileset && state.status === 'loading') state.status = 'idle';
    }
    await applyState();
  };

  const destroy = () => {
    if (disposed) return;
    disposed = true;
    loadSeq += 1;
    unsubscribeTerrain?.();
    removeFrameListener?.();
    resetFpsSample();
    const current = tileset;
    tileset = null;
    safeDestroyTileset(viewer, current);
    state.visible = false;
    state.blockedByTerrain = false;
    state.status = 'disposed';
    syncCredit();
    requestRender('city-buildings');
  };

  syncCredit();

  return { state, setEnabled, setTier, destroy };
}

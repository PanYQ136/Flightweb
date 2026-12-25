import * as Cesium from 'cesium';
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

/**
 * 夜间补光权重：按相机焦点处的太阳高度角平滑过渡。
 * 太阳 >= +6° 为白昼（0），<= -8° 为完全夜间（1），中间 smoothstep。
 * 只看太阳高度角而不是系统时钟小时，跨时区/手动调太阳都一致。
 * @param {number} elevationDeg
 * @returns {number} 0..1
 */
export function computeNightFactor(elevationDeg) {
  const e = Number(elevationDeg);
  if (!Number.isFinite(e) || e >= 6) return 0;
  if (e <= -8) return 1;
  const t = Math.max(0, Math.min(1, (6 - e) / 14));
  return t * t * (3 - 2 * t);
}

/**
 * 3D 建筑夜间补光 CustomShader。只在 nightFactor > 0 时向 PBR 材质的
 * material.emissive 叠加“基色 × 冷灰蓝半球光”，让 20:00 后的城市不再
 * 黑成纯剪影；白昼直接 return，不改 scene.light / globe.enableLighting，
 * 不碰地形与底图。冷灰蓝与 Cesium 的 PBR 线性空间一致。
 */
export function createBuildingsNightShader() {
  return new Cesium.CustomShader({
    uniforms: {
      u_nightFactor: { type: Cesium.UniformType.FLOAT, value: 0 },
      u_fillColor: {
        type: Cesium.UniformType.VEC3,
        value: new Cesium.Cartesian3(0.075, 0.095, 0.13),
      },
    },
    fragmentShaderText: /* glsl */ `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        if (u_nightFactor <= 0.001) {
          return;
        }
        // 冷灰蓝自发光：按世界法线的半球权重压暗立面与底面，保留屋顶亮面，
        // 避免整栋建筑被均匀自发光抹平成浅蓝灰“塑料块”。
        vec3 worldNormal = normalize(
          czm_inverseViewRotation * fsInput.attributes.normalEC
        );
        float skyWeight = mix(
          0.38,
          1.0,
          clamp(worldNormal.y * 0.5 + 0.5, 0.0, 1.0)
        );
        material.emissive +=
          (material.diffuse * u_fillColor * skyWeight +
            vec3(0.004, 0.005, 0.008)) *
          u_nightFactor;
      }
    `,
  });
}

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
    nightFill: 0,
  };

  let tileset = null;
  let loadSeq = 0;
  let inflight = null; // { seq, promise }
  let disposed = false;
  let retryAfter = 0;
  let lastFrameAt = 0;
  let lastFpsNotifyAt = 0;
  let fpsNotifyTimer = 0;
  const subscribers = new Set();
  const notify = () => {
    for (const listener of [...subscribers]) {
      try {
        listener(state);
      } catch {
        /* 订阅方异常不能打断渲染循环 */
      }
    }
  };
  // 采样发生在 scene.preRender 里，不能同步触发订阅方写 DOM；推迟到
  // 宏任务并合并同一轮通知，避免把设置面板更新塞进渲染关键路径。
  const scheduleNotify = () => {
    if (fpsNotifyTimer) return;
    fpsNotifyTimer = setTimeout(() => {
      fpsNotifyTimer = 0;
      if (!disposed) notify();
    }, 0);
  };
  let nightShader = null;
  let nightFactorApplied = -1;

  /** 每帧按 viewer.__sunInfo 的太阳高度角更新夜间补光 uniform（阈值 0.01）。 */
  const applyNightUniform = () => {
    if (!nightShader || !tileset) {
      state.nightFill = 0;
      return;
    }
    const factor = computeNightFactor(viewer.__sunInfo?.sunElevationDeg);
    state.nightFill = factor;
    if (Math.abs(factor - nightFactorApplied) < 0.01) return;
    nightFactorApplied = factor;
    nightShader.uniforms.u_nightFactor.value = factor;
    if (factor > 0) requestRender('city-buildings-night');
  };

  const attachNightFill = (ts) => {
    try {
      const shader = createBuildingsNightShader();
      ts.customShader = shader;
      nightShader = shader;
      nightFactorApplied = -1;
      applyNightUniform();
    } catch (error) {
      nightShader = null;
      console.warn('[cityBuildings] night fill shader unavailable:', error);
    }
  };

  const detachNightFill = (ts) => {
    nightShader = null;
    nightFactorApplied = -1;
    state.nightFill = 0;
    if (!ts || ts.isDestroyed?.()) return;
    try {
      if (ts.customShader) ts.customShader = null;
    } catch {
      /* tileset may already be torn down */
    }
  };

  const resetFpsSample = () => {
    if (fpsNotifyTimer) {
      clearTimeout(fpsNotifyTimer);
      fpsNotifyTimer = 0;
    }
    state.measuredFps = null;
    lastFrameAt = 0;
    lastFpsNotifyAt = 0;
  };

  // 仅做观测：统计 3D 建筑可见期间的实际渲染帧率，不据此改档或改分辨率。
  const sampleFrame = () => {
    // 后台标签页不渲染也不应采样；单帧超过 1s 的停顿（切标签/卡顿）丢弃。
    if (!state.visible || globalThis.document?.hidden) {
      lastFrameAt = 0;
      return;
    }
    const at = now();
    const previous = lastFrameAt;
    lastFrameAt = at;
    if (!previous) return;
    const delta = at - previous;
    if (!(delta > 0) || delta > 1000) return;
    const instant = Math.min(1000 / delta, 240);
    state.measuredFps =
      state.measuredFps == null
        ? instant
        : state.measuredFps * 0.85 + instant * 0.15;
    // 每秒左右通知一次订阅者，让设置面板的实测帧率文案跟上采样，
    // 不把 60fps 的 DOM 写入塞进每个渲染帧。
    if (at - lastFpsNotifyAt >= 1000) {
      lastFpsNotifyAt = at;
      scheduleNotify();
    }
  };
  const onScenePreRender = () => {
    // 建筑不可见（地形关闭/档位关闭）时不采样、不更新 uniform，避免每帧空转。
    if (!state.visible) return;
    sampleFrame();
    applyNightUniform();
  };
  const removeFrameListener =
    viewer.scene?.preRender?.addEventListener?.(onScenePreRender) || null;

  const requestRender =
    options.requestRender ||
    ((reason) => {
      if (!disposed && viewer && !viewer.isDestroyed?.()) {
        governorRequestRender(reason);
      }
    });

  const setCreditExpanded = (expanded) => {
    if (!creditEl) return;
    creditEl.classList?.toggle?.('is-expanded', expanded);
    creditEl.setAttribute?.('aria-expanded', expanded ? 'true' : 'false');
  };
  const toggleCredit = () => {
    if (!state.visible || !creditEl) return;
    const expanded = creditEl.getAttribute?.('aria-expanded') === 'true';
    setCreditExpanded(!expanded);
  };
  const onCreditClick = (event) => {
    // 署名若未来加入外链，点链接不应冒泡折叠/展开容器。
    if (event?.target?.closest?.('a')) return;
    toggleCredit();
  };
  const onCreditKeyDown = (event) => {
    if (event?.target?.closest?.('a')) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    toggleCredit();
  };
  const syncCredit = () => {
    if (!creditEl) return;
    creditEl.textContent = state.visible ? BUILDINGS_CREDIT_TEXT : '';
    creditEl.hidden = !state.visible;
    creditEl.title = state.visible ? BUILDINGS_CREDIT_TEXT : '';
    if (!state.visible) setCreditExpanded(false);
  };
  creditEl?.addEventListener?.('click', onCreditClick);
  creditEl?.addEventListener?.('keydown', onCreditKeyDown);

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
      // 首次 fromUrl 期间用户可能已切档；以落地时的当前档位为准，避免
      // 控件显示 detail 而 tileset 仍沿用旧 balanced 预算。
      const landingOptions = requestOptionsFor(tierDef);
      ts.maximumScreenSpaceError = landingOptions.maximumScreenSpaceError;
      ts.cacheBytes = landingOptions.cacheBytes;
      ts.maximumCacheOverflowBytes = landingOptions.maximumCacheOverflowBytes;
      viewer.scene.primitives.add(ts);
      tileset = ts;
      attachNightFill(ts);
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
    notify();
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
    notify();
  };

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {};
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  };

  const destroy = () => {
    if (disposed) return;
    disposed = true;
    loadSeq += 1;
    creditEl?.removeEventListener?.('click', onCreditClick);
    creditEl?.removeEventListener?.('keydown', onCreditKeyDown);
    unsubscribeTerrain?.();
    removeFrameListener?.();
    resetFpsSample();
    const current = tileset;
    tileset = null;
    detachNightFill(current);
    safeDestroyTileset(viewer, current);
    state.visible = false;
    state.blockedByTerrain = false;
    state.status = 'disposed';
    syncCredit();
    requestRender('city-buildings');
    subscribers.clear();
  };

  syncCredit();

  return { state, setEnabled, setTier, subscribe, destroy };
}

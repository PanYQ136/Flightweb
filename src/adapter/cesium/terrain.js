import * as Cesium from 'cesium';
import {
  TERRAIN_MODES,
  readStoredTerrainMode,
  resolveTerrainSelection,
  terrainUrlForMode,
  writeStoredTerrainMode,
} from '../../maps/terrain.js';

/**
 * 本地切片（相对地址）由 mago 生成，只有 octvertexnormals，没有 watermask；
 * 对本地地址不请求水面掩膜，避免无谓的 404/告警。
 */
function isLocalUrl(url) {
  return !/^(?:https?:)?\/\//i.test(String(url));
}

/**
 * 地形控制器：设置面板切换 / 启动时按 `?terrain=`、localStorage、env 决定初始模式。
 * 切换是异步的：成功后才替换 `viewer.terrainProvider`，失败保留原 provider 并只告警，
 * 保证不会因为一次 404 把已有地形清成白屏。
 *
 * 状态字段：
 *   mode     当前选择（off / reearth / local / custom）
 *   url      当前地址（off 为 null）
 *   status   idle / loading / ready / off / error
 *   error    最近一次失败原因（字符串）
 *   hasVertexNormals / hasWaterMask  当前 provider 的官方能力标记
 *
 * @param {import('cesium').Viewer} viewer
 * @param {{env?: Record<string, string|undefined>, search?: string, storage?: Storage, stored?: string|null}} [options]
 * @returns {{state: object, setMode: (mode: string) => Promise<object>, subscribe: (fn: Function) => Function, dispose: () => void}}
 */
export function createTerrainController(viewer, options = {}) {
  const {
    env = import.meta.env,
    search = globalThis.location?.search || '',
    storage,
    stored = readStoredTerrainMode(storage),
  } = options;
  const initial = resolveTerrainSelection(env, search, stored);

  const state = {
    mode: initial.mode,
    url: initial.url,
    status: initial.url ? 'loading' : 'off',
    error: null,
    hasVertexNormals: null,
    hasWaterMask: null,
  };
  const listeners = new Set();
  const providerCache = new Map();
  let ellipsoidProvider = null;
  let disposed = false;
  let seq = 0;

  const emit = () => {
    for (const listener of listeners) {
      try {
        listener({ ...state });
      } catch (error) {
        console.error('[terrain] listener failed', error);
      }
    }
  };
  const requestRender = () => viewer.scene?.requestRender?.();

  const providerFor = (url) => {
    if (providerCache.has(url)) return providerCache.get(url);
    const task = Cesium.CesiumTerrainProvider.fromUrl(url, {
      requestVertexNormals: true,
      requestWaterMask: !isLocalUrl(url),
    });
    const tracked = task.catch((error) => {
      providerCache.delete(url);
      throw error;
    });
    providerCache.set(url, tracked);
    return tracked;
  };

  const ellipsoid = () => {
    ellipsoidProvider ||= new Cesium.EllipsoidTerrainProvider();
    return ellipsoidProvider;
  };

  const apply = async (mode, url, { persist = false } = {}) => {
    if (disposed) return state;
    const token = (seq += 1);
    const previous = { mode: state.mode, url: state.url };
    state.mode = mode;
    state.url = url;
    state.status = url ? 'loading' : 'off';
    state.error = null;
    emit();

    if (!url) {
      viewer.terrainProvider = ellipsoid();
      requestRender();
      state.hasVertexNormals = false;
      state.hasWaterMask = false;
      if (persist) writeStoredTerrainMode(mode, storage);
      emit();
      return state;
    }

    try {
      const provider = await providerFor(url);
      if (disposed || token !== seq) return state;
      viewer.terrainProvider = provider;
      requestRender();
      state.status = 'ready';
      state.hasVertexNormals = Boolean(provider.hasVertexNormals);
      state.hasWaterMask = Boolean(provider.hasWaterMask);
      if (persist) writeStoredTerrainMode(mode, storage);
    } catch (error) {
      if (disposed || token !== seq) return state;
      state.status = 'error';
      state.error = String(error?.message || error);
      state.mode = previous.mode;
      state.url = previous.url;
      console.warn(`[terrain] 地形不可用（${url}），保留原 provider：`, error);
    } finally {
      if (token === seq) emit();
    }
    return state;
  };

  const setMode = (mode) => {
    if (!TERRAIN_MODES.includes(mode)) {
      return Promise.resolve(state);
    }
    return apply(mode, terrainUrlForMode(mode), { persist: true });
  };

  const controller = {
    state,
    setMode,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      seq += 1;
      listeners.clear();
      providerCache.clear();
      if (viewer.__terrain === controller) viewer.__terrain = null;
    },
  };
  viewer.__terrain = controller;

  if (initial.url) {
    // 后台加载：不阻塞首屏；失败只告警并保留默认椭球。
    void apply(initial.mode, initial.url);
  }

  return controller;
}

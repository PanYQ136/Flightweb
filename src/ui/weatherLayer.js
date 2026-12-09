/**
 * R12：天气雷达图层控制器（无独立入口）。
 *
 * 默认关闭、零请求；只有底部“天气”面板里的雷达图层按钮会触发
 * RainViewer manifest 请求，再用 Cesium UrlTemplateImageryProvider 叠加
 * 半透明雷达瓦片；同一按钮再次点击移除图层。
 *
 * 2026-12-03：删除右上角 #weather-toggle，雷达只由底部天气台控制，避免
 * 同一图层出现两个入口。控制器保留 frames / setFrame / setOpacity，
 * 供天气面板的时间帧与透明度滑杆复用。
 *
 * 设计边界：
 *  - 不再创建任何 DOM 按钮；图层生命周期完全由天气台驱动。
 *  - 每次开/关只发 1 次 manifest 请求（5 分钟缓存），瓦片请求由 Cesium 控制。
 *  - 上游失败返回 false，不抛异常、不产生 404；错误由天气台就地呈现。
 *  - 无定时器：状态只由面板交互驱动。
 */
import * as Cesium from 'cesium';

const MANIFEST_URL = 'https://api.rainviewer.com/public/weather-maps.json';
const HOST = 'https://tilecache.rainviewer.com';
const TTL_MS = 5 * 60 * 1000;

/** RainViewer 瓦片：/{path}/256/{z}/{x}/{y}/{color}/{smooth}_{snow}.png */
export function radarTileUrl(path) {
  return `${HOST}${path}/256/{z}/{x}/{y}/2/1_1.png`;
}

/** 解析 manifest 的 past 帧表；无有效帧返回空数组。纯函数，便于单测。 */
export function parseRadarFrames(raw) {
  const frames = raw?.radar?.past;
  if (!Array.isArray(frames)) return [];
  return frames
    .filter((f) => typeof f?.path === 'string' && f.path.startsWith('/'))
    .map((f) => ({
      path: f.path,
      timeMs: Number.isFinite(f.time) ? f.time * 1000 : null,
    }));
}

/** 取最近一帧雷达路径；失败返回 null，绝不抛。 */
export async function latestRadarPath(fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl(MANIFEST_URL, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const frames = parseRadarFrames(await res.json());
    return frames.at(-1)?.path ?? null;
  } catch {
    return null;
  }
}

export function createWeatherRadar({ viewer }) {
  if (!viewer) return { dispose() {} };
  let on = false;
  let layer = null;
  let frames = [];
  let selectedFrame = -1;
  let opacity = 0.55;
  let cachedAt = 0;

  const removeLayer = () => {
    if (layer) {
      viewer.imageryLayers.remove(layer, true);
      layer = null;
    }
  };
  const addLayer = (path, frameIndex) => {
    removeLayer();
    layer = viewer.imageryLayers.addImageryProvider(
      new Cesium.UrlTemplateImageryProvider({
        url: radarTileUrl(path),
        credit: 'RainViewer radar (free, keyless)',
        // RainViewer 公共雷达瓦片原生只到 z7；再深会返回
        // “Zoom Level Not Supported” 占位图，Cesium 在 z7 以上复用该级。
        maximumLevel: 7,
        enablePickFeatures: false,
      }),
    );
    layer.alpha = opacity;
    selectedFrame = frameIndex;
    return layer;
  };

  async function refreshFrames({ force = false } = {}) {
    if (!force && frames.length && Date.now() - cachedAt < TTL_MS)
      return frames;
    try {
      const res = await fetch(MANIFEST_URL, {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = parseRadarFrames(await res.json());
      if (!next.length) throw new Error('No radar frames');
      frames = next;
      cachedAt = Date.now();
      return frames;
    } catch {
      frames = [];
      cachedAt = Date.now();
      return frames;
    }
  }

  async function activate(frameIndex = -1) {
    if (!frames.length) await refreshFrames();
    if (!frames.length) {
      on = false;
      return false;
    }
    const index =
      Number.isInteger(frameIndex) && frameIndex >= 0
        ? Math.min(frameIndex, frames.length - 1)
        : frames.length - 1;
    addLayer(frames[index].path, index);
    on = true;
    return true;
  }

  function deactivate() {
    on = false;
    removeLayer();
  }

  async function toggle() {
    if (on) {
      deactivate();
      return false;
    }
    return activate(selectedFrame);
  }

  async function setFrame(frameIndex) {
    if (!frames.length) await refreshFrames();
    if (!frames.length) return false;
    const index = Math.max(
      0,
      Math.min(Number(frameIndex) || 0, frames.length - 1),
    );
    if (on) addLayer(frames[index].path, index);
    else selectedFrame = index;
    return true;
  }

  function setOpacity(alpha) {
    const next = Number(alpha);
    opacity = Number.isFinite(next) ? Math.max(0.1, Math.min(1, next)) : 0.55;
    if (layer) layer.alpha = opacity;
    return opacity;
  }

  return {
    get active() {
      return on;
    },
    get frames() {
      return frames;
    },
    get selectedFrame() {
      return selectedFrame;
    },
    get opacity() {
      return opacity;
    },
    refreshFrames,
    activate,
    deactivate,
    toggle,
    setFrame,
    setOpacity,
    dispose() {
      removeLayer();
    },
  };
}

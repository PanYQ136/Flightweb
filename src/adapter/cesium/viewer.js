import * as Cesium from 'cesium';
import {
  BASEMAP_MODE_STORAGE_KEY,
  BASEMAP_MODES,
  DEFAULT_BASEMAP_MODE,
  estimateTileLevel,
  isChinaLocation,
  resolveBaseImagery,
  shouldUseEsriForCenter,
} from '../../maps/imagery.js';
import { createQualityController } from '../../quality/apply.js';
import { loadQualitySettings } from '../../quality/store.js';
import { msaaSamplesForAntiAliasing } from '../../quality/schema.js';
import { installRenderGovernor } from '../../renderGovernor.js';
import {
  createCityBuildingsController,
  REEARTH_BUILDINGS_URL,
} from './cityBuildings.js';
import {
  readStoredCityBuildingsEnabled,
  readStoredCityBuildingsTier,
} from '../../maps/buildings.js';
import { createTerrainController } from './terrain.js';

const INITIAL_VIEW = {
  longitude: 118.1,
  latitude: 24.5,
  height: 12_000_000,
};

const MODES = new Set(BASEMAP_MODES);

function readStoredMode() {
  try {
    const stored = globalThis.localStorage?.getItem(BASEMAP_MODE_STORAGE_KEY);
    return MODES.has(stored) ? stored : null;
  } catch {
    return null;
  }
}

/**
 * Cesium viewer adapter.
 *
 * This is the only entry that knows how the application creates a Viewer and
 * which base imagery/camera it starts with. Application code receives the
 * resulting viewer and never builds Cesium widgets itself.
 */
export async function createViewer({
  containerId = 'cesiumContainer',
  gpuTier = 'high',
  gpuName = '',
} = {}) {
  const params = new URLSearchParams(globalThis.location?.search || '');
  const basemapParam = params.get('basemap');
  const initialMode =
    (MODES.has(basemapParam) ? basemapParam : null) ||
    readStoredMode() ||
    DEFAULT_BASEMAP_MODE;
  const prefer = basemapParam || initialMode;
  const isRtx3060 = /RTX\s*3060/i.test(String(gpuName || ''));
  const qualityProfile = {
    id: isRtx3060 ? 'rtx3060' : gpuTier,
    rtx3060: isRtx3060,
    gpuTier,
    msaaSamples: isRtx3060 ? 4 : 1,
    useBrowserRecommendedResolution: !isRtx3060,
    devicePixelRatio: globalThis.devicePixelRatio || 1,
    maximumScreenSpaceError: isRtx3060
      ? 1
      : gpuTier === 'low'
        ? 4
        : gpuTier === 'medium'
          ? 2
          : 2,
  };
  const qualitySettings = loadQualitySettings({ profile: qualityProfile });
  const base = await resolveBaseImagery({
    prefer,
    ionToken: import.meta.env?.VITE_CESIUM_ION_TOKEN,
    amapKey: import.meta.env?.VITE_AMAP_KEY,
    // 前端只透传开关，真实 tk 只存在于服务端 .env.local（同源代理转发）。
    tiandituKey: import.meta.env?.VITE_TIANDITU_ENABLED ? 'server-proxy' : '',
  });

  const initialSource = base.initialSource || base.layers[0]?.source;
  const baseLayers = base.layers.map(({ source, role, provider, credit }) => {
    const layer = new Cesium.ImageryLayer(provider);
    // 天地图基底与注记同属 tianditu；初始只显示解析器首选源的所有层。
    layer.show = source === initialSource;
    return { source, role, credit, layer };
  });
  const initialLayer =
    baseLayers.find((item) => item.source === initialSource)?.layer ||
    baseLayers[0]?.layer;
  // 保持官方 high-performance 默认；画质页若显式选 default，则在构造前覆盖。
  const webglOptions = {
    powerPreference: 'high-performance',
    premultipliedAlpha: Boolean(qualitySettings.premultipliedAlpha),
    antialias: Boolean(qualitySettings.contextAntialias),
    alpha: Boolean(qualitySettings.contextAlpha),
    // Cesium defaults this to true, which turns a Remote Desktop / software
    // WebGL context into a hard startup failure. Explicit false allows the
    // browser to fall back to software; hardware contexts are unaffected.
    // https://cesium.com/downloads/cesiumjs/releases/b24/Documentation/Context.html
    failIfMajorPerformanceCaveat: false,
  };
  if (qualitySettings.webglPowerPreference === 'default') {
    webglOptions.powerPreference = 'default';
  } else if (qualitySettings.webglPowerPreference === 'low-power') {
    webglOptions.powerPreference = 'low-power';
  }
  const viewer = new Cesium.Viewer(containerId, {
    // WebGL is only a preference; the browser/driver still chooses the GPU.
    // 低层 context 参数属于构造期，画质页修改后由“刷新以应用”生效。
    contextOptions: {
      allowTextureFilterAnisotropic: Boolean(
        qualitySettings.anisotropicFiltering,
      ),
      webgl: webglOptions,
    },
    // RTX 3060：官方 resolutionScale 路径，按 devicePixelRatio 渲染，文字/瓦片
    // 不再被 CSS 放大；MSAA 4× 与更高地形 LOD 由下方 profile 设置。
    useBrowserRecommendedResolution: !isRtx3060,
    msaaSamples: msaaSamplesForAntiAliasing(qualitySettings.antiAliasing),
    mapMode2D:
      qualitySettings.mapMode2D === 'rotate'
        ? Cesium.MapMode2D.ROTATE
        : Cesium.MapMode2D.INFINITE_SCROLL,
    requestRenderMode: Boolean(qualitySettings.requestRenderMode),
    shadows: Boolean(qualitySettings.shadowsEnabled),
    // P2-12：有本地高德 key 时使用「高德境内 + Esri 境外」互斥切换；
    // 无 key 时回退 GIBS。页面 credit 跟随当前 show=true 的唯一活动层。
    baseLayer: initialLayer,
    animation: false,
    baseLayerPicker: false,
    fullscreenButton: false,
    geocoder: false,
    homeButton: false,
    infoBox: false,
    navigationHelpButton: false,
    sceneModePicker: false,
    selectionIndicator: false,
    timeline: false,
  });
  for (const item of baseLayers) {
    if (item.layer !== initialLayer) viewer.imageryLayers.add(item.layer);
  }
  // The sun clock owns the absolute UTC instant; never let Cesium advance the
  // simulation clock behind requestRenderMode.
  viewer.clock.shouldAnimate = false;

  // 地形：controller 暴露在 viewer.__terrain 上，供设置面板“三维地形”切换。
  // 初始模式按 `?terrain=off|local|reearth` > localStorage > VITE_TERRAIN_URL >
  // 内置 Re:Earth 解析；后台加载，失败仅告警，不影响首屏。
  createTerrainController(viewer);

  const creditEl = globalThis.document?.querySelector('#imagery-credit');
  const changed = new Cesium.Event();
  let mode = initialMode;
  let userLocation = null;
  let state = null;
  let lastKey = '';

  const publish = (source, credit, reason) => {
    const nextState = {
      mode,
      source,
      credit,
      reason,
      userLocation,
      userInChina:
        userLocation == null
          ? null
          : isChinaLocation(userLocation.lon, userLocation.lat),
      availableSources: base.sources || [
        ...new Set(baseLayers.map((item) => item.source)),
      ],
      switchable: Boolean(base.switchable),
    };
    const key = JSON.stringify({
      mode: nextState.mode,
      source: nextState.source,
      reason: nextState.reason,
      user: nextState.userLocation
        ? [nextState.userLocation.lon, nextState.userLocation.lat]
        : null,
    });
    state = nextState;
    if (key === lastKey) return;
    lastKey = key;
    if (creditEl) {
      creditEl.textContent = credit;
      creditEl.title = credit;
      creditEl.setAttribute('aria-label', credit);
      creditEl.dataset.source = source;
    }
    viewer.__baseImagery = { source, credit };
    viewer.__baseImageryState = nextState;
    changed.raiseEvent(nextState);
  };

  const syncBaseLayer = () => {
    if (baseLayers.length === 0) return;
    const sources = base.sources || [
      ...new Set(baseLayers.map((item) => item.source)),
    ];
    const chooseChinaSource = () => {
      if (sources.includes('amap')) return 'amap';
      if (sources.includes('tianditu')) return 'tianditu';
      return 'esri';
    };
    const chooseForeignSource = () => {
      if (sources.includes('esri')) return 'esri';
      if (sources.includes('tianditu')) return 'tianditu';
      return 'amap';
    };

    let wanted = 'tianditu';
    let reason = 'manual';
    if (mode === 'auto') {
      if (sources.length === 1) {
        wanted = sources[0];
        reason = 'fallback';
      } else {
        const cart = viewer.camera.positionCartographic;
        const level = estimateTileLevel(
          cart?.height ?? INITIAL_VIEW.height,
          viewer.canvas?.clientHeight || 800,
        );
        const centerLon = Cesium.Math.toDegrees(cart?.longitude ?? 0);
        const centerLat = Cesium.Math.toDegrees(cart?.latitude ?? 0);
        if (userLocation) {
          if (!isChinaLocation(userLocation.lon, userLocation.lat)) {
            wanted = chooseForeignSource();
            reason = 'user-abroad';
          } else if (shouldUseEsriForCenter(centerLon, centerLat, level)) {
            wanted = chooseForeignSource();
            reason = 'view-abroad';
          } else {
            wanted = chooseChinaSource();
            reason = 'user-cn';
          }
        } else if (shouldUseEsriForCenter(centerLon, centerLat, level)) {
          wanted = chooseForeignSource();
          reason = 'view-center';
        } else {
          wanted = chooseChinaSource();
          reason = 'view-center';
        }
      }
    } else {
      wanted = mode;
      reason = 'manual';
    }

    let active = baseLayers.find((item) => item.source === wanted);
    if (!active) {
      active = baseLayers.find((item) => item.source === sources[0]);
      reason = 'unavailable';
    }
    if (!active) return;
    for (const item of baseLayers) {
      item.layer.show = item.source === active.source;
    }
    publish(active.source, active.credit, reason);
  };

  viewer.__baseImageryChanged = changed;
  viewer.__syncBaseLayer = syncBaseLayer;
  viewer.__getBaseImageryState = () => state;
  viewer.__setBaseImageryMode = (nextMode) => {
    if (!MODES.has(nextMode)) return state;
    mode = nextMode;
    syncBaseLayer();
    return state;
  };
  viewer.__setUserLocation = (location) => {
    userLocation =
      location && Number.isFinite(location.lon) && Number.isFinite(location.lat)
        ? {
            lon: Number(location.lon),
            lat: Number(location.lat),
            accuracy: Number(location.accuracy) || 0,
          }
        : null;
    syncBaseLayer();
    return state;
  };

  // 先定首帧活动层，再挂 moveEnd；避免首帧 credit 与实际 layer 不一致。
  syncBaseLayer();
  if (base.switchable) {
    viewer.camera.moveEnd.addEventListener(syncBaseLayer);
  }

  // The render governor owns scene.requestRenderMode from here on: it renders
  // continuously while an animator holds it (the flights layer holds for the
  // whole life of its per-frame animator) and only goes idle when nothing is
  // animating. Installing it BEFORE the quality controller means the profile
  // that follows talks to the governor rather than to the raw scene flag.
  installRenderGovernor(viewer);

  // 3D 城市叠加层：默认关闭、零首屏请求；设置面板「地形」页可开关并按需加载。
  viewer.__cityBuildings = createCityBuildingsController(viewer, {
    url: import.meta.env?.VITE_BUILDINGS_TILESET_URL || REEARTH_BUILDINGS_URL,
    tier: readStoredCityBuildingsTier() || undefined,
    fromUrl: (targetUrl, requestOptions) =>
      Cesium.Cesium3DTileset.fromUrl(targetUrl, requestOptions),
  });

  const quality = createQualityController(viewer, {
    profile: qualityProfile,
    settings: qualitySettings,
  });
  viewer.__qualityProfile = {
    ...qualityProfile,
    msaaSamples: viewer.scene.msaaSamples,
    maximumScreenSpaceError: quality.state.globeSse,
  };
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(
      INITIAL_VIEW.longitude,
      INITIAL_VIEW.latitude,
      INITIAL_VIEW.height,
    ),
  });
  syncBaseLayer();

  // 仅在用户显式开启过时恢复，且不阻塞首屏；缺失/默认情况下保持零请求。
  if (readStoredCityBuildingsEnabled() === true) {
    void viewer.__cityBuildings.setEnabled(true);
  }

  return viewer;
}

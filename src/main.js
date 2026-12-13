import 'cesium/Build/Cesium/Widgets/widgets.css';
import { preloadLocale } from './i18n/catalogs.js';
import {
  applyDocumentTranslations,
  persistLocale,
  prepareLocale,
  setLocale,
  t,
} from './i18n/index.js';
import { applyDocumentLanguage, resolveLocale } from './i18n/locale.js';
import { installButtonJelly } from './ui/buttonJelly.js';
import { createLocaleSelector } from './ui/localeSelect.js';
import { installPanelJelly } from './ui/panelJelly.js';

function showStartupFailure(error) {
  console.error('[Flights] startup failed', error);
  const banner = document.querySelector('#fallback-banner');
  if (!banner) return;
  banner.textContent = `Startup failed: ${error?.message || error}`;
  banner.hidden = false;
}

/*
 * The boot locale honors an explicit choice (?lang= or a stored one) first;
 * a fresh visitor boots zh-CN (R2 裁决). `languages: []` keeps boot
 * deterministic (browser language never silently overrides the product
 * default). The zh catalog (~177KB) is prefetched before scene modules and
 * IS counted in the cold-start budget — resampled ≥3× on real GPU after this
 * change (_logs/coldstart-defaultzh.json), threshold literal untouched.
 * The catalog still loads before the scene modules — t() is synchronous, so
 * a catalog that arrived later would leave the first frame untranslated.
 */
async function boot() {
  const bootLocale = resolveLocale({ languages: [] });
  applyDocumentLanguage(document, bootLocale);
  // P1-13：词表加载失败（null）时回退英文首帧，而不是带着空词表渲染键名。
  // P2 启动并行：词表与 Cesium 运行时互不依赖，串行 await 会多一次完整往返。
  const bootCatalogPromise = preloadLocale(bootLocale);
  const runtimeModulePromise = import('./adapter/cesium/runtime.js');
  const bootCatalog = await bootCatalogPromise;
  const effectiveLocale =
    bootLocale !== 'en' && !bootCatalog ? 'en' : bootLocale;
  if (effectiveLocale !== bootLocale) {
    console.warn(`[i18n] catalog for ${bootLocale} unavailable; booting en`);
    applyDocumentLanguage(document, effectiveLocale);
  }
  setLocale(effectiveLocale);
  applyDocumentTranslations(document);
  // 所有按钮（含后续动态生成的机场/图层按钮）共用一次委托式果冻反馈。
  const disposeButtonJelly = installButtonJelly(document);
  // P2-14：?lang= 显式选择要持久化，下次无参启动沿用同一语言。
  if (new URLSearchParams(globalThis.location?.search || '').get('lang'))
    persistLocale(effectiveLocale);

  const { waitForCesiumRuntime } = await runtimeModulePromise;
  const connection = globalThis.navigator?.connection;
  const slowNetwork =
    Boolean(connection?.saveData) ||
    /^(slow-2g|2g|3g)$/.test(connection?.effectiveType || '');
  await waitForCesiumRuntime({ timeoutMs: slowNetwork ? 45_000 : 30_000 });
  // P2 首帧并行：六个模块彼此独立，Promise.all 让它们的网络请求同时出发；
  // 执行顺序仍由解构后的调用顺序决定（GPU 探测依旧在 createViewer 之前）。
  const [
    { createViewer },
    { createFlightsApp, isVerifyMode },
    { initWorldOverlay, destroyWorldOverlay },
    { initTrackedReadout, destroyTrackedReadout },
    { detectGpuProfile },
    { setCoordFrame },
  ] = await Promise.all([
    import('./adapter/cesium/viewer.js'),
    import('./app/createFlightsApp.js'),
    import('./overlays/worldOverlay.js'),
    import('./view/trackedReadout.js'),
    import('./compat/legacyCapabilities.js'),
    import('./geo/coordFrame.js'),
  ]);

  // 增强 D：GPU 探测必须在 createViewer 之前（探测上下文会主动 lose）。
  // ?gpu=low|medium|high 覆盖；localStorage 记住自动降档结果。
  const bootParams = new URLSearchParams(globalThis.location?.search || '');
  const gpuOverride = ['low', 'medium', 'high'].includes(bootParams.get('gpu'))
    ? bootParams.get('gpu')
    : null;
  let storedTier = null;
  try {
    storedTier = globalThis.localStorage?.getItem('gev:gpu-tier');
  } catch {
    /* 忽略 */
  }
  const gpuProfile = detectGpuProfile();
  // RTX 3060：固定从 high 起步，避免沿用上一块核显留下的低档；后续仍由
  // 既有的 FPS 自动降档兜底。
  const isRtx3060 = /RTX\s*3060/i.test(gpuProfile.name);
  const gpuTier =
    gpuOverride ||
    (isRtx3060
      ? 'high'
      : ['low', 'medium', 'high'].includes(storedTier)
        ? storedTier
        : gpuProfile.tier);
  globalThis.__GEV_GPU_TIER = gpuTier;
  globalThis.__GEV_GPU_NAME = gpuProfile.name;

  // 增强 B：高德（GCJ-02）底图时可选显示对齐；?gcj=1 或持久化选择开启。
  // 默认 GIBS / ion 为 WGS-84，无需纠偏。
  let gcjStored = null;
  try {
    gcjStored = globalThis.localStorage?.getItem('gev:gcj');
  } catch {
    /* 忽略 */
  }
  setCoordFrame(
    bootParams.get('gcj') === '1' || gcjStored === '1' ? 'gcj' : 'wgs',
  );

  const viewer = await createViewer({ gpuTier, gpuName: gpuProfile.name });
  // The tracked three-line card is painted by the shared world-overlay host;
  // without these two inits the layer publishes gevLabelModel into a host that
  // was never created and the card never appears (E6).
  initWorldOverlay(viewer);
  initTrackedReadout(viewer);
  // R8：历史航迹缓存先于 app 创建，详情卡剖面曲线复用同一份缓存（折叠零请求）。
  const { createHistoryTrack } =
    await import('./layers/flights/historyTrack.js');
  const historyTrack = createHistoryTrack(viewer);
  let historyPanel = null;
  const app = createFlightsApp({
    viewer,
    getProfileSeries: (id) => historyTrack.series(id),
    onLayerDestroy: () => {
      historyTrack.clear();
      historyPanel?.resetState?.();
    },
    // 极端场景面板跟随数据源模式：只有 demo 时挂载，live 时立即卸载。
    onModeChange: syncDemoPanel,
  });
  // 验收钩子：teardown 断言需要 app 级 destroy（停 pump + 拆 layer），
  // 仅拆 layer 会留下 app 自己的 poll interval，属误报残留。
  // 生产构建只在回环地址上响应 ?verify=1（见 createFlightsApp.isVerifyMode）。
  if (isVerifyMode()) {
    window.__flightsApp = app;
    // R8 验收钩子：剖面曲线复用航迹缓存的按需加载入口（折叠态不调用即零请求）。
    window.__loadHistory = (id, hours) => historyTrack.load(id, hours);
    window.__seedHistory = (id, rows, hours) =>
      historyTrack.seedRows(id, rows, hours);
  }

  // 展开型面板（迷你卡、二级浮层、details）共用按尺寸动态时长的果冻。
  const disposePanelJelly = installPanelJelly(document);

  /*
   * Minimal entry points for two capabilities whose logic migrated but whose
   * GEV host controls did not (E10 / E11):
   *   T — toggle the tracked contact into the TR-3B Easter egg (and back);
   *   C — toggle cockpit mode (own ship hidden, far contacts become pips,
   *       tracked trail hidden, overlay cards suppressed).
   * The cockpit event/body-class contract is the one the layers and the
   * world-overlay host already listen for; no new mechanism is introduced.
   */
  const { toggleTr3b } = await import('./domain/tr3bRegistry.js');
  const { default: flightsLayer } = await import('./app/flightsLayer.js');
  let cockpitOn = document.body.classList.contains('cockpit-mode');
  const onEntryKey = (event) => {
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const key = String(event.key || '').toLowerCase();
    if (key === 't') {
      const id = flightsLayer.getTrackedSubject?.()?.id;
      if (id) {
        toggleTr3b(id);
        // P3-2：立即刷新已跟随标签/卡片，不等下一次快照更新。
        flightsLayer.refreshTr3b?.(id);
      }
      return;
    }
    if (key === 'c') {
      cockpitOn = !cockpitOn;
      document.body.classList.toggle('cockpit-mode', cockpitOn);
      window.dispatchEvent(
        new CustomEvent('gev:cockpit-mode-changed', {
          detail: {
            active: cockpitOn,
            on: cockpitOn,
            subjectId: flightsLayer.getTrackedSubject?.()?.id || null,
          },
        }),
      );
    }
  };
  window.addEventListener('keydown', onEntryKey);

  // 增强 A：历史航迹面板（折叠态零请求）+ 增强 D：FPS 自动降档监控。
  const { createHistoryPanel } = await import('./ui/historyPanel.js');
  historyPanel = createHistoryPanel({
    host:
      document.querySelector('#flight-status .status-body') ||
      document.querySelector('#flight-status'),
    getTrackedId: () => flightsLayer.getTrackedSubject?.()?.id || null,
    getTrackedInfo: () => flightsLayer.getTrackedInfo?.() ?? null,
    history: historyTrack,
  });
  let lastHistRefreshMs = 0;

  // R9：独立地图工具栏（朝北/定位/视角三态），不占 status-head 布局断言。
  const { createMapControls } = await import('./ui/mapControls.js');
  const mapControls = createMapControls({
    viewer,
    host: document.querySelector('#cesiumContainer'),
    getTrackedId: () => flightsLayer.getTrackedSubject?.()?.id || null,
    flights: flightsLayer,
    t,
  });

  // R12：天气雷达控制器。入口只保留底部“天气”面板，不再挂右上角按钮。
  const { createWeatherRadar } = await import('./ui/weatherLayer.js');
  const weatherRadar = createWeatherRadar({ viewer });

  // UI 广度扩展：底部命令坞（搜索/组件/回放），全部复用既有 API，boot 零请求。
  const { createCommandDock } = await import('./ui/commandDock.js');
  const commandDock = createCommandDock({
    host: document.querySelector('#cesiumContainer'),
    viewer,
    flights: flightsLayer,
    history: historyTrack,
    getTrackedId: () => flightsLayer.getTrackedSubject?.()?.id || null,
    t,
  });

  // 状态卡折叠控制器：标题按钮 + 详情卡 / 命令坞两处附加触发面（点击 + 悬停）。
  const { createStatusFold } = await import('./ui/statusFold.js');
  const statusFold = createStatusFold();

  // R14：Variflight 对标功能套件（右侧工具 / 天气六层 / 机场详情 / 底部扩展），
  // 全部 additive、独立容器、默认关闭、boot 零请求；不碰 3 键/3 按钮门禁断言。
  let airportLayer = null;
  const { createMapTools } = await import('./ui/mapTools.js');
  const mapTools = createMapTools({
    viewer,
    host: document.querySelector('#cesiumContainer'),
    t,
    onAirportToggle: () => airportLayer?.toggle() === true,
  });
  // 右下角镜头高度读数：独立小卡，放在详情卡右侧留白，默认常显。
  const { createCameraAltitude } = await import('./ui/cameraAltitude.js');
  const cameraAltitude = createCameraAltitude({
    viewer,
    host: document.body,
    t,
  });
  const { createWeatherSuite } = await import('./ui/weatherSuite.js');
  const weatherSuite = createWeatherSuite({
    viewer,
    host: document.querySelector('#cesiumContainer'),
    t,
    flights: flightsLayer,
    radar: weatherRadar,
  });
  const { createAirportDetail } = await import('./ui/airportDetail.js');
  const { createAirportScene } = await import('./view/airportScene.js');
  const airportScene = createAirportScene({ viewer });
  const airportDetail = createAirportDetail({
    host: document.querySelector('#cesiumContainer'),
    viewer,
    flights: flightsLayer,
    t,
    onAirport: (airport) => airportScene.show(airport),
    onSceneClear: () => airportScene.clear(),
  });
  const { createAirportLayer } = await import('./ui/airportLayer.js');
  airportLayer = createAirportLayer({
    host: document.querySelector('#cesiumContainer'),
    viewer,
    t,
    onSelect: (airport) => airportDetail.load(airport?.icao),
    onStateChange: (active) => mapTools.setAirportActive(active),
  });
  const { createDockExtras } = await import('./ui/dockExtras.js');
  const dockExtras = createDockExtras({
    host: document.querySelector('#cesiumContainer'),
    viewer,
    t,
    flights: flightsLayer,
    tabsHost: commandDock.tabsHost,
  });

  /*
   * 极端场景面板跟当前数据源模式绑定：demo 时挂载、live 时立即卸载。
   * ?demo 冷启动、状态栏手动切 demo、实时失败自动回退都会触发；
   * 面板自身默认折叠，未展开时不会启动模拟或改相机。
   */
  let demoScenarioPanel = null;
  let demoPanelLoading = null;
  function syncDemoPanel(mode) {
    if (mode === 'demo') {
      if (demoScenarioPanel || demoPanelLoading) return;
      demoPanelLoading = import('./ui/demoScenarioPanel.js')
        .then(({ createDemoScenarioPanel }) => {
          // 异步加载期间可能已经切回 live，不能再把面板补出来。
          if (app.mode !== 'demo' || demoScenarioPanel) return;
          demoScenarioPanel = createDemoScenarioPanel({
            viewer,
            host: document.querySelector('#cesiumContainer'),
            enabled: true,
          });
          globalThis.__variflightDemoScenario = demoScenarioPanel;
        })
        .catch((error) => {
          console.error('[DemoScenario] mount failed', error);
        })
        .finally(() => {
          demoPanelLoading = null;
        });
      return;
    }
    demoScenarioPanel?.dispose();
    demoScenarioPanel = null;
    globalThis.__variflightDemoScenario = null;
  }

  // 验收/外部调用 seam：只读，不新增网络/定时器。
  globalThis.__variflight = {
    airport: (code) => airportDetail.load(code),
    airports: airportLayer,
    replay: (target, hours) => commandDock.openReplay(target, hours),
    airportScene,
    layers: weatherSuite,
    tools: mapTools,
    get demoScenario() {
      return demoScenarioPanel;
    },
    statusFold,
  };
  // 可选机场入口：?airport=ZBAA 直接打开详情并把镜头落到机场场景；
  // 显式参数才触发，普通启动仍保持零额外请求。
  const bootAirport = bootParams.get('airport');
  if (bootAirport) void airportDetail.load(bootAirport);

  // R11：主渲染 context 的 GPU 型号徽标（与分档/__GEV_GPU_NAME 完全解耦）。
  const { getRenderGpuLabel } = await import('./data/renderGpu.js');
  const renderGpuLabel = getRenderGpuLabel(viewer);
  globalThis.__renderGpuLabel = renderGpuLabel;
  // 验收探针：主 context 复读（与显示同源），不新增网络/定时器。
  globalThis.__gpuProbe = () => getRenderGpuLabel(viewer);
  const gpuBadge = document.createElement('span');
  gpuBadge.id = 'gpu-label';
  const paintGpuBadge = () => {
    gpuBadge.textContent = `${t('High performance')} · ${
      renderGpuLabel || t('GPU model unreadable')
    }`;
    // 徽标宽度受限会截断长型号（如 RTX 3060 Laptop GPU），hover 可见全文。
    gpuBadge.title = gpuBadge.textContent;
  };
  paintGpuBadge();
  mapControls.element.appendChild(gpuBadge);

  // 增强 D：FPS 自动降档监控（10 s 一窗）。
  const FPS_WINDOW_MS = 10_000;
  // 首窗不计：启动时在载瓦片/编译着色器，帧率天然偏低，与 GPU 档位无关。
  const FPS_WARMUP_MS = 15_000;
  // 连续 2 个低帧窗口（约 20 s）才降档：一次卡顿——弹窗、拖拽、切回标签页——
  // 不足以判定 GPU 跟不上。
  const FPS_LOW_WINDOWS = 2;
  const FPS_LOW = 30;
  // 回升：连续 12 个窗口（约 2 min）≥ 58 fps，且当前档位低于"启动检测档位"
  // （即曾被自动降档）。每会话最多回升一次，避免上下抖动。
  const FPS_GOOD_WINDOWS = 12;
  const FPS_GOOD = 58;
  const GPU_TIERS = ['high', 'medium', 'low'];
  const bootAtMs = performance.now();
  let fpsFrames = 0;
  let fpsWindowStart = performance.now();
  let lowWindows = 0;
  let goodWindows = 0;
  let autoUpgraded = false;
  // 上次会话的自动降档结果（localStorage）比检测档位低 → 同样允许回升。
  let recoverable =
    gpuProfile.tier !== gpuTier &&
    GPU_TIERS.indexOf(gpuTier) > GPU_TIERS.indexOf(gpuProfile.tier);
  // 页面不可见时 postRender 停摆：旧实现按墙钟计窗，切回标签页后首窗 elapsed
  // 巨大而帧数≈0 → fps≈0 → 误降档并永久写入 localStorage。可见性变化时重开
  // 窗口，隐藏期间的时间与帧数一概不计。
  const onFpsVisibility = () => {
    fpsFrames = 0;
    fpsWindowStart = performance.now();
    lowWindows = 0;
    goodWindows = 0;
  };
  document.addEventListener('visibilitychange', onFpsVisibility);
  const applyGpuTier = (next, kind, fps) => {
    globalThis.__GEV_GPU_TIER = next;
    // #3：降档交给画质控制器，让它同时管 globe SSE、MSAA/抗锯齿与渲染分辨率。
    // 只写 SSE 是原来的天花板 —— rtx3060 档的 4×MSAA 与 devicePixelRatio
    // 全分辨率在构造期写死，降档碰不到，降到最低档仍只有 ~35 fps。
    // applyAutoTier 内部已处理「用户显式接管画质页则完全让路」，并且不会把
    // 自动值持久化成用户设置。
    if (typeof viewer.__quality?.applyAutoTier === 'function') {
      viewer.__quality.applyAutoTier(next);
    } else if (!viewer.__qualityManaged) {
      // 无画质控制器时的兜底：保持旧语义。
      viewer.scene.globe.maximumScreenSpaceError = next === 'low' ? 4 : 2;
    }
    try {
      globalThis.localStorage?.setItem('gev:gpu-tier', next);
    } catch {
      /* 忽略 */
    }
    // 落盘 _logs/gpu-tier.json（服务端有界写入），供验收取证。
    fetch('/api/gpu-tier', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({
        tier: next,
        reason: kind,
        fps: Math.round(fps),
        renderer: globalThis.__GEV_GPU_NAME || null,
        at: new Date().toISOString(),
      }),
    }).catch(() => {});
  };
  const removeFpsListener = viewer.scene.postRender.addEventListener(() => {
    // 历史面板可见性刷新（1s 节流，复用 postRender，BFCache 冻结时自然停摆）。
    const nowMs = performance.now();
    if (nowMs - lastHistRefreshMs > 1000) {
      lastHistRefreshMs = nowMs;
      historyPanel.refresh();
    }
    fpsFrames += 1;
    if (nowMs - fpsWindowStart < FPS_WINDOW_MS) return;
    const elapsed = nowMs - fpsWindowStart;
    const fps = (fpsFrames * 1000) / elapsed;
    fpsFrames = 0;
    fpsWindowStart = nowMs;
    if (nowMs - bootAtMs < FPS_WARMUP_MS) return; // 预热期不参与判定
    if (fps < FPS_LOW) {
      lowWindows += 1;
      goodWindows = 0;
    } else if (fps >= FPS_GOOD) {
      goodWindows += 1;
      lowWindows = 0;
    } else {
      lowWindows = 0;
      goodWindows = 0;
    }
    // ?gpu= 显式钉档时不自动升降档（operator 意图优先）。
    if (gpuOverride) return;
    const idx = GPU_TIERS.indexOf(globalThis.__GEV_GPU_TIER || 'high');
    const detectedIdx = GPU_TIERS.indexOf(gpuProfile.tier);
    if (
      lowWindows >= FPS_LOW_WINDOWS &&
      idx >= 0 &&
      idx < GPU_TIERS.length - 1
    ) {
      lowWindows = 0;
      recoverable = true;
      applyGpuTier(GPU_TIERS[idx + 1], 'auto-down', fps);
      return;
    }
    if (
      goodWindows >= FPS_GOOD_WINDOWS &&
      recoverable &&
      !autoUpgraded &&
      idx - 1 >= detectedIdx
    ) {
      goodWindows = 0;
      autoUpgraded = true;
      applyGpuTier(GPU_TIERS[idx - 1], 'auto-recover', fps);
    }
  });

  // P2-13：pagehide 单一 owner。顺序固定为"停数据源/拆 layer（app.destroy，
  // 幂等）→ 拆 tracked readout → 拆 world overlay → 解键盘"，不再依赖三个
  // 独立监听器的注册顺序；BFCache（persisted）由 app 内部监听器挂起/恢复。
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    removeFpsListener();
    document.removeEventListener('visibilitychange', onFpsVisibility);
    mapControls.dispose();
    statusFold.dispose();
    commandDock.dispose();
    mapTools.dispose();
    cameraAltitude.dispose();
    weatherSuite.dispose();
    weatherRadar.dispose();
    airportDetail.dispose();
    airportScene.dispose();
    airportLayer?.dispose();
    dockExtras.dispose();
    demoScenarioPanel?.dispose();
    viewer.__terrain?.dispose?.();
    viewer.__quality?.dispose?.();
    historyPanel.dispose();
    historyTrack.dispose();
    app.destroy();
    destroyTrackedReadout();
    destroyWorldOverlay();
    disposeButtonJelly();
    disposePanelJelly();
    window.removeEventListener('keydown', onEntryKey);
  });

  createLocaleSelector({
    onChange: async (next) => {
      const catalog = await prepareLocale(next);
      // A failed catalog fetch must not leave <html lang>/storage claiming a
      // locale the page cannot render: keep the current locale (t() falls
      // back to English) and let the select snap back on settle.
      if (!catalog && next !== 'en') return;
      setLocale(next);
      applyDocumentLanguage(document, next);
      persistLocale(next);
      applyDocumentTranslations(document);
      mapControls.refresh();
      commandDock.refresh();
      mapTools.refresh();
      weatherSuite.refresh();
      airportDetail.refresh();
      airportLayer?.refresh();
      dockExtras.refresh();
      paintGpuBadge();
    },
  });

  void app
    .start()
    .then(() => syncDemoPanel(app.mode))
    .catch((error) => {
      console.error('[Flights] startup failed', error);
      const banner = document.querySelector('#fallback-banner');
      if (banner) {
        banner.textContent = t('Startup failed: {error}', {
          error: error?.message || error,
        });
        banner.hidden = false;
      }
    });
}

boot().catch(showStartupFailure);

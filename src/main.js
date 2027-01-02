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
import { getRenderGpuLabel } from './data/renderGpu.js';
import { resolveBootGcjMode, resolveBootGpuTier } from './boot/bootConfig.js';
import { installEntryShortcuts } from './ui/entryShortcuts.js';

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
  // 启动档位与 ?gpu= 覆盖由 bootConfig 解析；不读取/写入 FPS 自动降档结果，
  // 避免一次低帧窗口把整幅底图永久降成低分辨率。
  const search = globalThis.location?.search || '';
  const bootParams = new URLSearchParams(search);
  const gpuProfile = detectGpuProfile();
  const { gpuTier } = resolveBootGpuTier({ search, profile: gpuProfile });
  globalThis.__GEV_GPU_TIER = gpuTier;
  globalThis.__GEV_GPU_NAME = gpuProfile.name;
  // 触摸设备标记：供 3D 模型预算/就绪超时区分手机（GPU 名称与核心数常被误判为桌面 high）。
  globalThis.__GEV_GPU_MOBILE = gpuProfile.mobile === true;

  // 增强 B：高德（GCJ-02）底图时可选显示对齐；?gcj=1 或持久化选择开启。
  // 默认 GIBS / ion 为 WGS-84，无需纠偏。
  setCoordFrame(
    resolveBootGcjMode({ search, storage: globalThis.localStorage }) === true
      ? 'gcj'
      : 'wgs',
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
  const app = createFlightsApp({
    viewer,
    getProfileSeries: (id) => historyTrack.series(id),
    onLayerDestroy: () => {
      historyTrack.clear();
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
  const entryShortcuts = installEntryShortcuts({
    win: window,
    doc: document,
    flightsLayer,
    toggleTr3b,
  });

  // Boot UI（历史面板 / 工具栏 / 命令坞 / 机场 / 设置天气等）由一个动态
  // chunk 一次性加载；内部模块静态导入并行到达，构造顺序与旧串行版本一致。
  // 这样既去掉了十余跳串行请求瀑布，也保留了 __variflight 的同步 seam。
  const renderGpuLabel = getRenderGpuLabel(viewer);
  const { mountBootUi } = await import('./ui/bootUi.js');
  const ui = mountBootUi({
    viewer,
    flights: flightsLayer,
    history: historyTrack,
    getMode: () => app.mode,
    t,
    gpuLabel: renderGpuLabel,
  });
  const {
    mapControls,
    gpuBadge,
    location,
    weatherRadar,
    commandDock,
    statusFold,
    mapTools,
    cameraAltitude,
    weatherSuite,
    airportDetail,
    airportScene,
    airportLayer,
    dockExtras,
    threeLabPanel,
    dockTabMotion,
    dockPanelMorph,
  } = ui;

  // R11：主渲染 context 的 GPU 型号徽标（与分档/__GEV_GPU_NAME 完全解耦）。
  // 独立徽标已在 bootUi 中同步挂载；这里只发布验收只读探针。
  globalThis.__renderGpuLabel = renderGpuLabel;
  // 验收探针：主 context 复读（与显示同源），不新增网络/定时器。
  globalThis.__gpuProbe = () => getRenderGpuLabel(viewer);

  /*
   * 极端场景面板跟当前数据源模式绑定：demo 时挂载、live 时立即卸载。
   * ?demo 冷启动、状态栏手动切 demo、实时失败自动回退都会触发；
   * 面板自身默认折叠，未展开时不会启动模拟或改相机。
   */
  let demoScenarioPanel = null;
  let demoPanelLoading = null;
  let syncedMode = null;
  function syncDemoPanel(mode) {
    // R4-05：仅在真实模式切换（非首次同步）时关闭旧回放面板，避免
    // demo 航迹/标记残留到 live，或 live 航迹残留到 demo；首次同步不关，
    // 以免打断 ?replay= 深链的延迟打开。
    const modeChanged = syncedMode !== null && syncedMode !== mode;
    syncedMode = mode;
    if (modeChanged) commandDock?.closeReplay?.();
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
    gpuBadge,
  };
  // Replay and demo scenario share the camera/playback clock: opening replay
  // pauses and detaches the demo follow camera; starting demo playback closes
  // any open replay panel.
  const onReplayOpened = () => {
    demoScenarioPanel?.suspend?.();
  };
  const onDemoPlaybackStarted = () => {
    commandDock?.closeReplay?.();
  };
  window.addEventListener('gev:replay-opened', onReplayOpened);
  window.addEventListener('gev:demo-playback-started', onDemoPlaybackStarted);
  // 可选机场入口：?airport=ZBAA 直接打开详情并把镜头落到机场场景；
  // 显式参数才触发，普通启动仍保持零额外请求。
  const bootAirport = bootParams.get('airport');
  if (bootAirport) void airportDetail.load(bootAirport);

  // P2-13：pagehide 单一 owner。顺序固定为"停数据源/拆 layer（app.destroy，
  // 幂等）→ 拆 tracked readout → 拆 world overlay → 解键盘"，不再依赖三个
  // 独立监听器的注册顺序；BFCache（persisted）由 app 内部监听器挂起/恢复。
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    window.removeEventListener('gev:replay-opened', onReplayOpened);
    window.removeEventListener(
      'gev:demo-playback-started',
      onDemoPlaybackStarted,
    );
    mapControls.dispose();
    gpuBadge.dispose();
    statusFold.dispose();
    commandDock.dispose();
    mapTools.dispose();
    cameraAltitude.dispose();
    weatherSuite.dispose();
    weatherRadar.dispose();
    airportDetail.dispose();
    airportScene.dispose();
    airportLayer?.dispose();
    dockTabMotion.dispose();
    dockPanelMorph.dispose();
    dockExtras.dispose();
    threeLabPanel?.dispose();
    location.dispose();
    demoScenarioPanel?.dispose();
    viewer.__cityBuildings?.destroy?.();
    viewer.__terrain?.dispose?.();
    viewer.__quality?.dispose?.();
    historyTrack.dispose();
    app.destroy();
    destroyTrackedReadout();
    destroyWorldOverlay();
    disposeButtonJelly();
    disposePanelJelly();
    entryShortcuts.dispose();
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
      gpuBadge.refresh();
      commandDock.refresh();
      mapTools.refresh();
      weatherSuite.refresh();
      airportDetail.refresh();
      airportLayer?.refresh();
      dockExtras.refresh();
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

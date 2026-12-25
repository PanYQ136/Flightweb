/**
 * E-3：dockExtras 事件接线。
 * 4A：设置面板改为三 tab（常规 / 画质 / 地形），Esc 一次关闭。
 * 后续拆分：定位、配置/高级工具、Tab 导航分别下沉到独立模块；
 * 本文件只保留面板/天气互斥、悬停预览和顶层接线。
 */
import { BASEMAP_MODE_STORAGE_KEY, BASEMAP_MODES } from '../../maps/imagery.js';
import {
  writeStoredCityBuildingsEnabled,
  writeStoredCityBuildingsTier,
} from '../../maps/buildings.js';
import { normalizeBuildingsTier } from '../../quality/buildingsBudget.js';
import {
  markOverlayOpened,
  markOverlayClosed,
  isTopmostOverlay,
} from '../escapeStack.js';
import { getCoordFrame, setCoordFrame } from '../../geo/coordFrame.js';
import {
  createLocationController,
  locationErrorMessage,
} from '../locationController.js';
import { createConfigTools } from './configTools.js';
import { createSettingsTabs } from './settingsTabs.js';

/** 009：设置在 Esc 归属表里的 id。 */
const SETTINGS_OVERLAY_ID = 'settings';
/** 天气面板的 Esc 归属 id，和设置共用同一套浮层规则。 */
const WEATHER_OVERLAY_ID = 'weather';
/** 与 commandDock 共用的坞内浮层切换事件。 */
const DOCK_OVERLAY_OPEN_EVENT = 'flight-dock-overlay-open';

const MODES = BASEMAP_MODES;

export function wireDockExtrasEvents({
  doc,
  viewer,
  t,
  refs,
  flights,
  panel,
  buttons,
  handlers,
  notify,
  updates,
  qualityPageUi,
  location: sharedLocation,
}) {
  const {
    tabs,
    indicator,
    mainPage,
    qualityPage,
    terrainPage,
    terrainRadios,
    buildingsToggle,
    buildingsTierRadios = [],
    radios,
    coordRadios = [],
    closeBtn,
  } = refs;
  const { updateQuality, updateTerrain, updateBuildingsBudget, updateStatus } =
    updates;
  const panels = [mainPage, qualityPage, terrainPage];

  let disposed = false;

  const ownsLocation = !sharedLocation;
  const location = sharedLocation || createLocationController({ viewer });
  const requestLocation = async ({ force = false, silent = false } = {}) => {
    const result = await location.locate({ force });
    if (disposed || result?.cancelled) return result;
    if (result?.ok) {
      if (!silent) notify(t('Location updated'));
    } else if (!silent) {
      notify(locationErrorMessage(result?.error, t));
    }
    updateStatus();
    return result;
  };
  const unsubscribeLocation = location.subscribe(() => {
    if (!disposed) updateStatus();
  });

  const updateCoord = () => {
    const frame = getCoordFrame();
    for (const radio of coordRadios) {
      const checked = radio.value === frame;
      radio.checked = checked;
      radio.closest('label')?.classList.toggle('is-selected', checked);
    }
  };
  const onCoordChange = (event) => {
    const next = event.target?.value === 'gcj' ? 'gcj' : 'wgs';
    const frame = setCoordFrame(next);
    try {
      globalThis.localStorage?.setItem('gev:gcj', frame === 'gcj' ? '1' : '0');
    } catch {
      /* 隐私模式忽略持久化 */
    }
    updateCoord();
    notify(t('Coordinate display updated'));
  };
  for (const radio of coordRadios) {
    radio.addEventListener('change', onCoordChange);
  }

  const onModeChange = (event) => {
    const next = event.target?.value;
    if (!MODES.includes(next)) return;
    viewer?.__setBaseImageryMode?.(next);
    try {
      globalThis.localStorage?.setItem(BASEMAP_MODE_STORAGE_KEY, next);
    } catch {
      /* 隐私模式忽略持久化 */
    }
    updateStatus();
    if (next === 'auto' && !location.wasAttempted()) void requestLocation();
  };
  for (const radio of radios) radio.addEventListener('change', onModeChange);

  const onBaseImageryChanged = () => {
    updateStatus();
    updateQuality();
  };
  viewer?.__baseImageryChanged?.addEventListener(onBaseImageryChanged);

  const unsubscribeTerrain = viewer?.__terrain?.subscribe?.(() =>
    updateTerrain(),
  );
  const unsubscribeBuildings = viewer?.__cityBuildings?.subscribe?.(() => {
    if (!disposed) updateBuildingsBudget();
  });

  const onTerrainChange = (event) => {
    const next = event.target?.value;
    if (!['off', 'reearth', 'local'].includes(next)) return;
    void viewer?.__terrain?.setMode?.(next);
  };
  for (const radio of terrainRadios) {
    radio.addEventListener('change', onTerrainChange);
  }

  const setBuildingsEnabled = (enabled, { persist = true } = {}) => {
    const next = Boolean(enabled);
    if (persist) writeStoredCityBuildingsEnabled(next);
    const pending = viewer?.__cityBuildings?.setEnabled?.(next);
    updateTerrain();
    Promise.resolve(pending).then(
      () => {
        if (!disposed) updateTerrain();
      },
      () => {
        if (!disposed) updateTerrain();
      },
    );
  };

  const onBuildingsToggle = (event) => {
    setBuildingsEnabled(Boolean(event.target?.checked));
  };
  buildingsToggle?.addEventListener('change', onBuildingsToggle);

  const setBuildingsTier = (tier, { persist = true } = {}) => {
    const normalized = normalizeBuildingsTier(tier);
    if (!normalized) return;
    if (persist) writeStoredCityBuildingsTier(normalized);
    viewer?.__cityBuildings?.setTier?.(normalized);
    updateTerrain();
  };
  const onBuildingsTierChange = (event) => {
    setBuildingsTier(event.target?.value);
  };
  for (const radio of buildingsTierRadios) {
    radio.addEventListener('change', onBuildingsTierChange);
  }

  const configTools = createConfigTools({
    doc,
    viewer,
    flights,
    qualityPageUi,
    refs,
    radios,
    terrainRadios,
    t,
    notify,
    setBuildingsEnabled,
    setBuildingsTier,
  });
  const updateAdvanced = configTools.updateAdvanced;

  const tabsUi = createSettingsTabs({
    tabs,
    panels,
    panel,
    indicator,
    qualityPageUi,
    updateStatus,
    updateTerrain,
  });
  const { setActiveTab } = tabsUi;

  let peek = ''; // 'settings' | 'weather' | ''
  const PEEK_OPEN_MS = 140;
  const PEEK_CLOSE_MS = 260;
  let peekTimer = 0;
  let hoverTimer = 0;
  const clearPeekTimer = () => {
    if (peekTimer) {
      clearTimeout(peekTimer);
      peekTimer = 0;
    }
  };
  const clearHoverTimer = () => {
    if (hoverTimer) {
      clearTimeout(hoverTimer);
      hoverTimer = 0;
    }
  };

  const closeSettings = ({ restoreFocus = true } = {}) => {
    panel.hidden = true;
    markOverlayClosed(SETTINGS_OVERLAY_ID);
    setActiveTab(0);
    const settingsBtn = buttons.get('settings');
    settingsBtn?.classList.remove('is-active');
    settingsBtn?.setAttribute('aria-expanded', 'false');
    if (peek === 'settings') {
      peek = '';
      clearPeekTimer();
    }
    if (restoreFocus) settingsBtn?.focus?.();
  };

  const syncWeatherButton = () => {
    const weather = doc.getElementById('weather-suite');
    const weatherBtn = buttons.get('weather');
    const open = Boolean(weather && !weather.hidden);
    weatherBtn?.classList.toggle('is-active', open);
    weatherBtn?.setAttribute('aria-expanded', String(open));
  };

  const announceOverlayOpen = (id) => {
    doc.dispatchEvent(
      new CustomEvent(DOCK_OVERLAY_OPEN_EVENT, { detail: { id } }),
    );
  };

  const closeWeather = ({ restoreFocus = false, notifyUser = false } = {}) => {
    const weather = doc.getElementById('weather-suite');
    if (!weather || weather.hidden) return;
    weather.hidden = true;
    markOverlayClosed(WEATHER_OVERLAY_ID);
    syncWeatherButton();
    if (peek === 'weather') {
      peek = '';
      clearPeekTimer();
    }
    if (notifyUser) notify(t('Weather panel hidden'));
    if (restoreFocus) buttons.get('weather')?.focus?.();
  };

  const openWeather = ({ quiet = false } = {}) => {
    const weather = doc.getElementById('weather-suite');
    if (!weather) {
      notify(t('Weather layers unavailable'));
      return;
    }
    // 与设置互斥：键盘触发时没有 pointerdown，这里也必须先收设置。
    if (!panel.hidden) closeSettings({ restoreFocus: false });
    weather.hidden = false;
    markOverlayOpened(WEATHER_OVERLAY_ID);
    syncWeatherButton();
    if (!quiet) {
      notify(t('Weather panel shown'));
      doc.querySelector('#weather-suite .ws-btn')?.focus?.();
    }
    announceOverlayOpen(WEATHER_OVERLAY_ID);
  };

  const openSettings = ({ focus = true } = {}) => {
    // R4/009：浮层互斥——设置与天气不同时占据屏幕，打开一个先收另一个。
    closeWeather({ restoreFocus: false });
    panel.hidden = false;
    setActiveTab(0);
    markOverlayOpened(SETTINGS_OVERLAY_ID);
    announceOverlayOpen(SETTINGS_OVERLAY_ID);
    updateCoord();
    updateStatus();
    updateQuality();
    updateTerrain();
    updateAdvanced();
    if (!location.wasAttempted()) {
      const state = viewer?.__getBaseImageryState?.();
      if (state?.mode === 'auto') void requestLocation();
    }
    if (focus) (closeBtn || tabs[0])?.focus?.();
    buttons.get('settings')?.classList.add('is-active');
    buttons.get('settings')?.setAttribute('aria-expanded', 'true');
  };

  const onSettings = () => {
    clearHoverTimer();
    if (!panel.hidden) {
      closeSettings();
      return;
    }
    peek = '';
    openSettings();
  };
  const onClose = () => closeSettings();
  const onKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    if (!panel.hidden && isTopmostOverlay(SETTINGS_OVERLAY_ID)) {
      // 009：设置不是最上层时（例如它上面还压着源菜单）不抢这次 Esc。
      event.preventDefault();
      closeSettings();
      return;
    }
    const weather = doc.getElementById('weather-suite');
    if (weather && !weather.hidden && isTopmostOverlay(WEATHER_OVERLAY_ID)) {
      event.preventDefault();
      closeWeather({ restoreFocus: true });
    }
  };
  const onDocPointer = (event) => {
    const weather = doc.getElementById('weather-suite');
    const weatherBtn = buttons.get('weather');
    if (
      weather &&
      !weather.hidden &&
      !weather.contains(event.target) &&
      !weatherBtn?.contains(event.target)
    ) {
      closeWeather({ restoreFocus: false });
    }
    if (panel.hidden) return;
    if (
      panel.contains(event.target) ||
      buttons.get('settings')?.contains(event.target)
    )
      return;
    closeSettings({ restoreFocus: false });
  };
  const onDockOverlayOpen = (event) => {
    const id = event.detail?.id;
    // 详情卡出现时自己折成 94px 小条，不应关闭设置/天气等用户正在用的覆盖层。
    if (id === 'detail') return;
    if (id === SETTINGS_OVERLAY_ID || id === WEATHER_OVERLAY_ID) return;
    closeSettings({ restoreFocus: false });
    closeWeather({ restoreFocus: false });
  };
  const onWeatherDismiss = () => closeWeather({ restoreFocus: true });

  buttons.get('settings')?.addEventListener('click', onSettings);
  buttons.get('settings')?.setAttribute('aria-haspopup', 'dialog');
  buttons.get('settings')?.setAttribute('aria-expanded', 'false');
  buttons.get('weather')?.setAttribute('aria-haspopup', 'dialog');
  syncWeatherButton();
  closeBtn?.addEventListener('click', onClose);
  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('pointerdown', onDocPointer);
  doc.addEventListener(DOCK_OVERLAY_OPEN_EVENT, onDockOverlayOpen);
  doc.addEventListener('weather-suite-dismiss', onWeatherDismiss);

  // 默认 esri 是手动源，不在启动时主动定位；auto 仍保留原行为。
  if (viewer?.__getBaseImageryState?.()?.mode === 'auto')
    void requestLocation();
  setActiveTab(0);
  updateCoord();
  updateStatus();
  updateQuality();
  updateTerrain();
  updateAdvanced();

  handlers.set('weather', () => {
    const weather = doc.getElementById('weather-suite');
    if (!weather) return notify(t('Weather layers unavailable'));
    clearHoverTimer();
    if (weather.hidden) {
      peek = '';
      openWeather();
    } else {
      closeWeather({ restoreFocus: true, notifyUser: true });
    }
  });
  for (const [key, h] of handlers)
    buttons.get(key)?.addEventListener('click', h);

  /* ── Tab 悬停预览：设置 / 天气。进入 Tab 摊开面板，离开「Tab + 面板」
     260ms 后收起；点击 Tab 或点面板内部钉住。触屏没有 hover 语义，跳过。 */
  const settingsBtn = buttons.get('settings');
  const weatherBtn = buttons.get('weather');
  const weatherEl = () => doc.getElementById('weather-suite');
  const peekRegions = () => [settingsBtn, panel, weatherBtn, weatherEl()];
  const inPeekRegion = (node) =>
    Boolean(node) && peekRegions().some((el) => el?.contains?.(node));
  const onPeekOver = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!inPeekRegion(event.target)) return;
    clearPeekTimer();
    const tab = event.target.closest?.('.dock-tab');
    const id =
      tab === settingsBtn ? 'settings' : tab === weatherBtn ? 'weather' : '';
    if (!id) {
      clearHoverTimer();
      return;
    }
    const open =
      id === 'settings'
        ? !panel.hidden
        : Boolean(weatherEl() && !weatherEl().hidden);
    // 悬停驻留 140ms 才摊开：快速点击不会被悬停抢先，点击保持开关语义。
    clearHoverTimer();
    if (open) return;
    hoverTimer = setTimeout(() => {
      hoverTimer = 0;
      if (id === 'settings') openSettings({ focus: false });
      else openWeather({ quiet: true });
      peek = id;
    }, PEEK_OPEN_MS);
  };
  const onPeekOut = (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!inPeekRegion(event.target)) return;
    if (inPeekRegion(event.relatedTarget)) return;
    clearHoverTimer();
    if (!peek) return;
    clearPeekTimer();
    // 天气台在右上角，离底坞有一段距离；给它更长的收起宽限，鼠标移过去不至于半路关掉。
    const delay = peek === 'weather' ? 1100 : PEEK_CLOSE_MS;
    peekTimer = setTimeout(() => {
      peekTimer = 0;
      if (!peek) return;
      if (peek === 'settings') closeSettings({ restoreFocus: false });
      else closeWeather();
      peek = '';
    }, delay);
  };
  const onPeekDown = (event) => {
    clearHoverTimer();
    if (!peek) return;
    const el = peek === 'settings' ? panel : weatherEl();
    if (!el?.contains(event.target)) return;
    peek = '';
    clearPeekTimer();
  };
  doc.addEventListener('pointerover', onPeekOver);
  doc.addEventListener('pointerout', onPeekOut);
  doc.addEventListener('pointerdown', onPeekDown);

  return {
    refreshAdvanced: updateAdvanced,
    dispose() {
      disposed = true;
      clearPeekTimer();
      clearHoverTimer();
      peek = '';
      viewer?.__baseImageryChanged?.removeEventListener(onBaseImageryChanged);
      buttons.get('settings')?.removeEventListener('click', onSettings);
      for (const [key, h] of handlers)
        buttons.get(key)?.removeEventListener('click', h);
      for (const radio of radios)
        radio.removeEventListener('change', onModeChange);
      for (const radio of terrainRadios)
        radio.removeEventListener('change', onTerrainChange);
      buildingsToggle?.removeEventListener('change', onBuildingsToggle);
      for (const radio of buildingsTierRadios)
        radio.removeEventListener('change', onBuildingsTierChange);
      closeBtn?.removeEventListener('click', onClose);
      for (const radio of coordRadios) {
        radio.removeEventListener('change', onCoordChange);
      }
      tabsUi.dispose();
      unsubscribeTerrain?.();
      unsubscribeBuildings?.();
      unsubscribeLocation();
      if (ownsLocation) location.dispose();
      configTools.dispose();
      qualityPageUi?.dispose?.();
      markOverlayClosed(SETTINGS_OVERLAY_ID);
      markOverlayClosed(WEATHER_OVERLAY_ID);
      doc.removeEventListener('keydown', onKeyDown);
      doc.removeEventListener('pointerdown', onDocPointer);
      doc.removeEventListener(DOCK_OVERLAY_OPEN_EVENT, onDockOverlayOpen);
      doc.removeEventListener('weather-suite-dismiss', onWeatherDismiss);
      doc.removeEventListener('pointerover', onPeekOver);
      doc.removeEventListener('pointerout', onPeekOut);
      doc.removeEventListener('pointerdown', onPeekDown);
    },
  };
}

/**
 * E-3：dockExtras 事件接线（纯结构提取，零行为改动）。
 * 接线顺序、初始更新时机与 dispose 拆卸顺序与原内联实现逐位一致。
 * 4A：设置面板改为三 tab（常规 / 画质 / 地形），Esc 一次关闭。
 */
import {
  BASEMAP_MODE_STORAGE_KEY,
  BASEMAP_MODES,
  DEFAULT_BASEMAP_MODE,
} from '../../maps/imagery.js';
import { locateDevice } from '../../compat/legacyCapabilities.js';
import {
  markOverlayOpened,
  markOverlayClosed,
  isTopmostOverlay,
} from '../escapeStack.js';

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
}) {
  const {
    tabs,
    indicator,
    mainPage,
    qualityPage,
    terrainPage,
    terrainRadios,
    radios,
    locateBtn,
    closeBtn,
    resetAllBtn,
    exportConfigBtn,
    importConfigInput,
    mobilePresetBtn,
    restoreRenderBtn,
    healthEl,
  } = refs;
  const { setStatus, updateQuality, updateTerrain, updateStatus } = updates;
  const panels = [mainPage, qualityPage, terrainPage];

  let locating = false;
  let locationAttempted = false;
  let disposed = false;

  const requestLocation = async ({ force = false } = {}) => {
    if (locating || disposed) return;
    locating = true;
    locationAttempted = true;
    locateBtn.disabled = true;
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
        locateBtn.disabled = false;
        updateStatus();
      }
    }
  };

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
    if (next === 'auto' && !locationAttempted) void requestLocation();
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

  const onTerrainChange = (event) => {
    const next = event.target?.value;
    if (!['off', 'reearth', 'local'].includes(next)) return;
    void viewer?.__terrain?.setMode?.(next);
  };
  for (const radio of terrainRadios) {
    radio.addEventListener('change', onTerrainChange);
  }

  /* ── 高级：诊断、配置快照、恢复默认、移动端渲染预设 ───────────── */
  let renderBeforeMobile = null;
  const setCheckedRadio = (list, value) => {
    const radio = list.find((r) => r.value === value);
    if (!radio) return false;
    if (!radio.checked) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  };
  const updateAdvanced = () => {
    if (!healthEl) return;
    const stats =
      flights?.getStats?.() || globalThis.__flights?.getStats?.() || {};
    const source = stats.source || t('Unknown source');
    const count = Number.isFinite(stats.count) ? stats.count : 0;
    const state = stats.stale
      ? t('Stale')
      : stats.error
        ? t('Degraded')
        : t('Live');
    const updated = Number.isFinite(stats.lastUpdate)
      ? new Date(stats.lastUpdate).toLocaleTimeString()
      : '—';
    const base =
      viewer?.__getBaseImageryState?.()?.label ||
      viewer?.__getBaseImageryState?.()?.mode ||
      '—';
    const gpu =
      doc.getElementById('gpu-label')?.textContent?.trim() || t('Unknown GPU');
    healthEl.textContent = `${t('Data source health')} · ${count.toLocaleString()} ${t('aircraft')} · ${state} · ${source} · ${updated} · ${base} · ${gpu}`;
  };
  const downloadJson = (name, payload) => {
    const blob = new globalThis.Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    doc.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  };
  const onResetAll = () => {
    qualityPageUi?.reset();
    setCheckedRadio(radios, DEFAULT_BASEMAP_MODE);
    setCheckedRadio(terrainRadios, 'off');
    try {
      globalThis.localStorage?.removeItem(BASEMAP_MODE_STORAGE_KEY);
    } catch {
      /* 隐私模式忽略 */
    }
    updateAdvanced();
    notify(t('Settings restored'));
  };
  const onExportConfig = () => {
    const basemap =
      viewer?.__getBaseImageryState?.()?.mode ||
      globalThis.localStorage?.getItem(BASEMAP_MODE_STORAGE_KEY) ||
      null;
    downloadJson(
      `flightweb-config-${new Date().toISOString().slice(0, 10)}.json`,
      {
        schema: 'flightweb-config/v1',
        exportedAt: new Date().toISOString(),
        basemap,
        terrain: viewer?.__terrain?.state?.mode ?? null,
        quality: viewer?.__quality?.state ?? null,
        diagnostics: globalThis.__flights?.getStats?.() ?? null,
      },
    );
    notify(t('Config exported'));
  };
  const onImportConfig = async () => {
    const file = importConfigInput?.files?.[0];
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      if (payload?.basemap) setCheckedRadio(radios, payload.basemap);
      if (payload?.terrain) setCheckedRadio(terrainRadios, payload.terrain);
      if (payload?.quality && typeof payload.quality === 'object') {
        for (const [key, value] of Object.entries(payload.quality)) {
          try {
            viewer?.__quality?.set?.(key, value);
          } catch {
            /* 单项未知/只读，跳过 */
          }
        }
        qualityPageUi?.refresh();
      }
      updateAdvanced();
      notify(t('Config imported'));
    } catch {
      notify(t('Config import failed'));
    } finally {
      if (importConfigInput) importConfigInput.value = '';
    }
  };
  const onMobilePreset = () => {
    if (!viewer) return;
    renderBeforeMobile = {
      resolutionScale: viewer.resolutionScale,
      targetFrameRate: viewer.targetFrameRate,
      fog: viewer.scene?.fog?.enabled,
    };
    viewer.resolutionScale = 0.8;
    viewer.targetFrameRate = 30;
    if (viewer.scene?.fog) viewer.scene.fog.enabled = false;
    updateAdvanced();
    notify(t('Mobile power saving applied'));
  };
  const onRestoreRender = () => {
    if (!viewer) return;
    viewer.resolutionScale = renderBeforeMobile?.resolutionScale ?? 1;
    viewer.targetFrameRate = renderBeforeMobile?.targetFrameRate ?? 60;
    if (viewer.scene?.fog)
      viewer.scene.fog.enabled = renderBeforeMobile?.fog ?? true;
    renderBeforeMobile = null;
    updateAdvanced();
    notify(t('Rendering restored'));
  };
  resetAllBtn?.addEventListener('click', onResetAll);
  exportConfigBtn?.addEventListener('click', onExportConfig);
  importConfigInput?.addEventListener('change', onImportConfig);
  mobilePresetBtn?.addEventListener('click', onMobilePreset);
  restoreRenderBtn?.addEventListener('click', onRestoreRender);

  /** 4A：切换 tab，更新 aria-selected / roving tabindex / 可见 panel / 胶囊。 */
  const setActiveTab = (index, { focusTab = false } = {}) => {
    if (!tabs[index] || index < 0 || index >= tabs.length) return;
    tabs.forEach((tab, i) => {
      const selected = i === index;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[i].hidden = !selected;
    });
    panel.classList.toggle('is-quality-page', index === 1);
    if (indicator) indicator.style.transform = `translateX(${index * 100}%)`;
    if (index === 1) qualityPageUi?.refresh();
    else if (index === 2) updateTerrain();
    else updateStatus();
    if (focusTab) tabs[index].focus?.();
  };

  const onTabClick = (event) => {
    const index = tabs.indexOf(event.currentTarget);
    if (index >= 0) setActiveTab(index, { focusTab: true });
  };
  const onTabKeyDown = (event) => {
    const index = tabs.indexOf(event.currentTarget);
    if (index < 0) return;
    let next = index;
    switch (event.key) {
      case 'ArrowRight':
        next = (index + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = tabs.length - 1;
        break;
      case 'Enter':
      case ' ':
        break;
      default:
        return;
    }
    event.preventDefault();
    setActiveTab(next, { focusTab: true });
  };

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
    updateStatus();
    updateQuality();
    updateTerrain();
    updateAdvanced();
    if (!locationAttempted) {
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
  const onLocate = () => void requestLocation({ force: true });
  closeBtn?.addEventListener('click', onClose);
  for (const tab of tabs) {
    tab.addEventListener('click', onTabClick);
    tab.addEventListener('keydown', onTabKeyDown);
  }
  locateBtn?.addEventListener('click', onLocate);
  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('pointerdown', onDocPointer);
  doc.addEventListener(DOCK_OVERLAY_OPEN_EVENT, onDockOverlayOpen);
  doc.addEventListener('weather-suite-dismiss', onWeatherDismiss);

  // 默认 esri 是手动源，不在启动时主动定位；auto 仍保留原行为。
  if (viewer?.__getBaseImageryState?.()?.mode === 'auto')
    void requestLocation();
  setActiveTab(0);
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
      closeBtn?.removeEventListener('click', onClose);
      for (const tab of tabs) {
        tab.removeEventListener('click', onTabClick);
        tab.removeEventListener('keydown', onTabKeyDown);
      }
      locateBtn?.removeEventListener('click', onLocate);
      unsubscribeTerrain?.();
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
      resetAllBtn?.removeEventListener('click', onResetAll);
      exportConfigBtn?.removeEventListener('click', onExportConfig);
      importConfigInput?.removeEventListener('change', onImportConfig);
      mobilePresetBtn?.removeEventListener('click', onMobilePreset);
      restoreRenderBtn?.removeEventListener('click', onRestoreRender);
    },
  };
}

/**
 * R14 / 2026-11-28：天气台（机场实况 + 航路 + 图层）。
 *
 * 本文件是面板装配与交互控制器：
 *  - 纯解析/格式化在 `weatherSuiteModel.js`；
 *  - 灾害/图层简报 DOM 构建在 `weatherSuiteBriefing.js`；
 *  - 机场索引、天气/风场/台风/航路抓取与绘制在 `weatherSuiteOps.js`。
 *
 * 数据口径：
 *  - 机场 METAR / TAF：本地 /api/metar、/api/taf（NOAA AWC 公共域，服务端代理）；
 *  - 地表风：Open-Meteo 经 /api/open-meteo（同源代理，5 点采样，明确标注单点近似）；
 *  - 台风：同源 /api/typhoon（服务端代理 NHC CurrentStorms.json）；西太没有
 *    条目时明确提示以 CMA/JTWC 为准，不伪造；
 *  - 雷达：底部“天气”面板内的同一 RainViewer 图层，帧/透明度也在此控制；
 *  - 闪电 / 云图：无免费稳定源，按钮禁用并写明原因，不造假数据。
 *
 * 面板默认隐藏；机场索引动态 import（不进入首屏），所有上游请求只在用户
 * 打开面板或点击图层后发生。dispose 移除全部实体、监听和图层。
 */
import { notifyMapControlsToast } from './toast.js';
import { createWeatherLayers } from './weatherLayers.js';
import { createCameraLayer } from './cameraLayer.js';
import {
  CATEGORY_ORDER,
  DEFAULT_METAR_ICAO,
  HAZARD_CONTROLLER_KEYS,
  NEAREST_MAX_KM,
  WEATHER_LAYER_GROUPS,
  WEATHER_LAYER_ITEMS,
  resolveTrackedRoute,
} from './weatherSuiteModel.js';
import { createHazardBriefing } from './weatherSuiteBriefing.js';
import { createWeatherLayerOps } from './weatherSuiteOps.js';

export {
  formatAltitudeRange,
  parseStorms,
  projectWind,
  resolveTrackedRoute,
} from './weatherSuiteModel.js';

export function createWeatherSuite({
  viewer,
  host,
  t,
  flights,
  radar,
  hazards,
  doc = globalThis.document,
}) {
  if (!viewer || !host?.appendChild) return { element: null, dispose() {} };
  const panel = doc.createElement('div');
  panel.id = 'weather-suite';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  panel.setAttribute('aria-label', t('Weather station'));
  panel.setAttribute('aria-labelledby', 'ws-title');

  const notify = (msg) => notifyMapControlsToast(msg, doc);

  const mk = (tag, className, content) => {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (content != null) el.textContent = content;
    return el;
  };

  const header = mk('div', 'ws-head');
  const title = mk('b', 'ws-title', t('Weather station'));
  title.id = 'ws-title';
  const activeCount = mk('span', 'ws-active-count', '');
  activeCount.id = 'ws-active-count';
  activeCount.hidden = true;
  const close = mk('button', 'ws-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', t('Close'));
  close.addEventListener('click', () => {
    doc.dispatchEvent(new CustomEvent('weather-suite-dismiss'));
  });
  header.append(title, activeCount, close);

  const airportRow = mk('div', 'ws-airport-row');
  const select = doc.createElement('select');
  select.id = 'ws-airport';
  select.className = 'ws-select';
  select.setAttribute('aria-label', t('Airport'));
  const defaultOption = doc.createElement('option');
  defaultOption.value = DEFAULT_METAR_ICAO;
  defaultOption.textContent = `${DEFAULT_METAR_ICAO} · ${t('Beijing Capital')}`;
  select.appendChild(defaultOption);
  const nearest = mk('button', 'ws-btn ws-airport-near', t('Nearest'));
  nearest.type = 'button';
  nearest.id = 'ws-airport-near';
  airportRow.append(select, nearest);
  const airportHint = mk(
    'p',
    'ws-row-hint ws-airport-hint',
    t('Airport list: China only · Nearest within 300 km'),
  );
  airportHint.id = 'ws-airport-hint';

  const briefing = mk('div', 'ws-briefing');
  briefing.id = 'ws-briefing';
  briefing.hidden = true;
  briefing.setAttribute('aria-live', 'polite');

  const legend = mk('div', 'ws-legend');
  legend.setAttribute('aria-label', t('Flight category legend'));
  for (const cat of CATEGORY_ORDER) {
    const item = mk('span', `ws-legend-item ws-${cat.toLowerCase()}`, cat);
    const dot = mk('i', '', '');
    dot.setAttribute('aria-hidden', 'true');
    item.prepend(dot);
    legend.appendChild(item);
  }

  const layersHead = mk('div', 'ws-layers-head');
  const layersTitle = mk('span', 'ws-section-title', t('Weather layers'));
  const closeLayers = mk(
    'button',
    'ws-btn ws-close-layers',
    t('Close all layers'),
  );
  closeLayers.type = 'button';
  closeLayers.id = 'ws-close-layers';
  closeLayers.disabled = true;
  layersHead.append(layersTitle, closeLayers);
  const layerList = mk('div', 'ws-layer-list');
  const hazardBriefing = mk('div', 'ws-hazard-briefing');
  hazardBriefing.id = 'ws-hazard-briefing';
  hazardBriefing.hidden = true;
  hazardBriefing.setAttribute('aria-live', 'polite');

  const items = WEATHER_LAYER_ITEMS;
  const GROUPS = WEATHER_LAYER_GROUPS;
  const LABELS = new Map(items);
  const buttons = new Map();
  const state = Object.fromEntries(items.map(([k]) => [k, false]));
  const layers = { wind: [], typhoon: [], airport: [], route: [] };
  const weatherLayers = createWeatherLayers({ viewer });
  const cameraLayer = createCameraLayer({ viewer, t, host });

  const groupTitles = new Map();
  for (const group of GROUPS) {
    const section = mk('div', 'ws-layer-group');
    section.dataset.group = group.id;
    const head = mk('div', 'ws-group-title', t(group.title));
    groupTitles.set(group.id, head);
    section.appendChild(head);
    for (const key of group.keys) {
      const label = LABELS.get(key);
      const row = mk('div', 'ws-layer-row');
      const b = mk('button', 'ws-btn', t(label));
      b.type = 'button';
      b.id = `ws-${key}`;
      b.title = t(label);
      b.setAttribute('aria-pressed', 'false');
      b.dataset.layer = key;
      if (key === 'lightning') {
        b.disabled = true;
        b.textContent = `${t(label)} · ${t('No stable free source')}`;
        b.title = t('No stable free source');
      }
      const error = mk('p', 'wx-error', '');
      error.hidden = true;
      row.append(b, error);
      if (key === 'route') {
        const hint = mk('p', 'ws-row-hint', '');
        hint.id = 'ws-route-hint';
        hint.hidden = true;
        row.appendChild(hint);
      }
      buttons.set(key, b);
      section.appendChild(row);
    }
    layerList.appendChild(section);
  }
  const routeHint = layerList.querySelector('#ws-route-hint');

  const radarControls = mk('div', 'ws-radar-controls');
  radarControls.hidden = true;
  const radarFrameLabel = mk('label', 'ws-mini-label', t('Frame'));
  const frameSelect = doc.createElement('select');
  frameSelect.id = 'ws-radar-frame';
  frameSelect.className = 'ws-select ws-select-small';
  frameSelect.setAttribute('aria-label', t('Radar frame'));
  const radarOpacityLabel = mk('label', 'ws-mini-label', t('Opacity'));
  const opacity = doc.createElement('input');
  opacity.id = 'ws-radar-opacity';
  opacity.type = 'range';
  opacity.min = '10';
  opacity.max = '100';
  opacity.value = '55';
  opacity.className = 'ws-range';
  opacity.setAttribute('aria-label', t('Radar opacity'));
  radarControls.append(
    radarFrameLabel,
    frameSelect,
    radarOpacityLabel,
    opacity,
  );

  const routeBriefing = mk('div', 'ws-route-briefing');
  routeBriefing.id = 'ws-route-briefing';
  routeBriefing.hidden = true;

  const foot = mk(
    'p',
    'ws-foot',
    t(
      'Sources: NOAA AWC · Open-Meteo · RainViewer · NHC · NASA · GDACS · SWPC · IODA · Sentinel · CCTV. No source = no layer, never synthesized.',
    ),
  );

  panel.append(
    header,
    airportRow,
    airportHint,
    briefing,
    legend,
    layersHead,
    layerList,
    hazardBriefing,
    radarControls,
    routeBriefing,
    foot,
  );

  const clearGroup = (key) => {
    for (const e of layers[key] || []) viewer.entities.remove(e);
    layers[key] = [];
  };
  const clearAll = () => {
    clearGroup('wind');
    clearGroup('typhoon');
    clearGroup('airport');
    clearGroup('route');
  };

  const emitLayersChanged = () => {
    const count = Object.values(state).filter(Boolean).length;
    activeCount.hidden = count === 0;
    activeCount.textContent = count ? t('{n} active', { n: count }) : '';
    closeLayers.disabled = count === 0;
    const Ctor = doc.defaultView?.CustomEvent || globalThis.CustomEvent;
    if (typeof doc.dispatchEvent === 'function' && typeof Ctor === 'function') {
      doc.dispatchEvent(
        new Ctor('weather-layers-changed', { detail: { count } }),
      );
    }
  };

  const syncRouteAvailability = () => {
    const b = buttons.get('route');
    if (!b) return;
    if (state.route) {
      b.disabled = false;
      b.title = t('Route weather');
      routeHint.hidden = true;
      routeHint.textContent = '';
      return;
    }
    const resolved = resolveTrackedRoute(flights?.getTrackedDetail?.());
    if (resolved.ok) {
      b.disabled = false;
      b.title = t('Route weather');
      routeHint.hidden = true;
      routeHint.textContent = '';
      return;
    }
    const pending = resolved.messageKey === 'Route data is still loading';
    b.disabled = !pending;
    b.title = t(resolved.messageKey);
    routeHint.hidden = false;
    routeHint.textContent = t(resolved.messageKey);
  };

  const hazardBriefingBuilder = createHazardBriefing({ t, mk, cameraLayer });
  const renderHazardBriefing = () => {
    const current = hazards?.getState?.();
    const wx = weatherLayers.getState();
    const camState = cameraLayer.getState();
    const blocks = hazardBriefingBuilder.buildBlocks(current, wx, camState);
    hazardBriefing.replaceChildren(...blocks);
    hazardBriefing.hidden = blocks.length === 0;
  };

  const ops = createWeatherLayerOps({
    viewer,
    flights,
    notify,
    t,
    doc,
    mk,
    select,
    briefing,
    routeBriefing,
    buttons,
    state,
    layers,
    clearGroup,
    emitLayersChanged,
  });

  const populateRadarFrames = async ({ force = false } = {}) => {
    if (!radar) return;
    const frames = await radar.refreshFrames?.({ force });
    if (!frames?.length) {
      radarControls.hidden = false;
      frameSelect.replaceChildren();
      const option = doc.createElement('option');
      option.value = '';
      option.textContent = t('No radar frames');
      frameSelect.appendChild(option);
      return;
    }
    frameSelect.replaceChildren();
    frames.forEach((f, index) => {
      const option = doc.createElement('option');
      option.value = String(index);
      option.textContent = f.timeMs
        ? new Date(f.timeMs).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })
        : `${index + 1}`;
      frameSelect.appendChild(option);
    });
    const selected = Math.max(0, Number(radar.selectedFrame));
    frameSelect.value = String(
      selected >= 0 ? selected : Math.max(0, frames.length - 1),
    );
    radarControls.hidden = false;
  };

  const syncRadar = async () => {
    const b = buttons.get('radar');
    if (!b) return;
    if (!radar) {
      b.disabled = true;
      b.title = t('Weather radar unavailable');
      return;
    }
    state.radar = Boolean(radar.active);
    b.setAttribute('aria-pressed', String(state.radar));
    radarControls.hidden = !state.radar;
    if (state.radar) await populateRadarFrames();
  };

  const rowErrorState = new Map();
  const paintRowError = (key, message, level) => {
    const b = buttons.get(key);
    if (!b) return;
    let err = b.parentElement?.querySelector('.wx-error');
    if (!err) err = b.nextElementSibling;
    if (err) {
      err.textContent = message;
      err.dataset.level = level;
      err.hidden = false;
    }
  };
  /** spec: {messageKey, params?, level?: 'info'|'error'} 或旧式已翻译字符串 */
  const showRowError = (key, spec = null) => {
    const normalized =
      typeof spec === 'string' || spec == null
        ? { messageKey: spec || 'Weather layer unavailable', level: 'error' }
        : {
            messageKey: spec.messageKey || 'Weather layer unavailable',
            params: spec.params,
            level: spec.level === 'info' ? 'info' : 'error',
          };
    rowErrorState.set(key, normalized);
    paintRowError(
      key,
      t(normalized.messageKey, normalized.params),
      normalized.level,
    );
  };
  const clearRowError = (key) => {
    rowErrorState.delete(key);
    const b = buttons.get(key);
    const err = b?.parentElement?.querySelector('.wx-error');
    if (err) {
      err.hidden = true;
      delete err.dataset.level;
    }
  };

  /** Drop the route overlay whenever tracking is cleared or moved to another
   *  aircraft so stale origin/destination markers never linger on the globe. */
  const resetRouteLayer = () => {
    ops.invalidateRoute();
    clearGroup('route');
    routeBriefing.hidden = true;
    clearRowError('route');
    if (state.route) {
      state.route = false;
      buttons.get('route')?.setAttribute('aria-pressed', 'false');
    }
    syncRouteAvailability();
    emitLayersChanged();
  };
  const routeOwnerWindow = doc.defaultView ?? globalThis.window;
  routeOwnerWindow?.addEventListener(
    'gev:awareness-subject-selected',
    resetRouteLayer,
  );
  routeOwnerWindow?.addEventListener(
    'gev:awareness-subject-cleared',
    resetRouteLayer,
  );
  const onDetailEnrichment = (event) => {
    if (panel.hidden) return;
    const icao24 = event?.detail?.icao24;
    const detail = flights?.getTrackedDetail?.();
    if (!icao24 || detail?.icao24 === icao24) syncRouteAvailability();
  };
  routeOwnerWindow?.addEventListener(
    'gev:detail-enrichment',
    onDetailEnrichment,
  );

  const enable = async (key) => {
    if (key === 'metar') {
      const result = await ops.loadAirportWeather();
      if (result?.metar || result?.taf) return true;
      showRowError(key, { messageKey: 'Airport weather unavailable' });
      return false;
    }
    if (key === 'wind') {
      const result = await ops.addWindField();
      if (!result.ok) showRowError(key, result);
      return result.ok;
    }
    if (key === 'route') {
      const result = await ops.addRouteWeather();
      if (!result.ok && !result.cancelled) showRowError(key, result);
      return result.ok;
    }
    if (key === 'typhoon') {
      const result = await ops.addTyphoons();
      if (!result.ok) showRowError(key, result);
      return result.ok;
    }
    if (HAZARD_CONTROLLER_KEYS.includes(key)) {
      if (!hazards) {
        showRowError(key, t('Hazard layer unavailable'));
        return false;
      }
      try {
        const summary = await hazards.enable(key);
        if (summary) {
          renderHazardBriefing();
          return true;
        }
        showRowError(key, t('Hazard data unavailable'));
        return false;
      } catch {
        renderHazardBriefing();
        showRowError(key, t('Hazard data unavailable'));
        return false;
      }
    }
    if (key === 'cloud' || key === 'gfs') {
      try {
        const summary = await weatherLayers.enable(key);
        renderHazardBriefing();
        if (summary) return true;
        showRowError(key, t('Weather layer unavailable'));
        return false;
      } catch {
        renderHazardBriefing();
        showRowError(key, t('Weather layer unavailable'));
        return false;
      }
    }
    if (key === 'cameras') {
      try {
        const summary = await cameraLayer.enable();
        renderHazardBriefing();
        if (summary) return true;
        showRowError(key, t('Camera data unavailable'));
        return false;
      } catch {
        renderHazardBriefing();
        showRowError(key, t('Camera data unavailable'));
        return false;
      }
    }
    if (key === 'radar') {
      if (!radar) {
        showRowError(key);
        return false;
      }
      const ok = await radar.activate();
      if (!ok) showRowError(key, t('Weather radar unavailable'));
      else {
        await populateRadarFrames();
        radarControls.hidden = false;
      }
      return ok;
    }
    return false;
  };

  const disable = async (key) => {
    if (key === 'metar') {
      for (const e of layers.airport) viewer.entities.remove(e);
      layers.airport = [];
      briefing.hidden = true;
      return;
    }
    if (key === 'wind') clearGroup('wind');
    else if (key === 'typhoon') clearGroup('typhoon');
    else if (key === 'route') {
      clearGroup('route');
      routeBriefing.hidden = true;
    } else if (HAZARD_CONTROLLER_KEYS.includes(key)) {
      hazards?.disable(key);
      renderHazardBriefing();
    } else if (key === 'cloud' || key === 'gfs') {
      weatherLayers.disable(key);
      renderHazardBriefing();
    } else if (key === 'cameras') {
      cameraLayer.disable();
      renderHazardBriefing();
    } else if (key === 'radar' && radar) {
      radar.deactivate();
      radarControls.hidden = true;
    }
  };

  let closingAll = false;
  const onToggle = async (key) => {
    const b = buttons.get(key);
    if (!b || b.disabled || closingAll) return;
    const was = Boolean(state[key]);
    b.disabled = true;
    clearRowError(key);
    try {
      if (was) {
        await disable(key);
        state[key] = false;
      } else {
        state[key] = Boolean(await enable(key));
      }
      b.setAttribute('aria-pressed', String(state[key]));
    } catch {
      state[key] = false;
      b.setAttribute('aria-pressed', 'false');
      showRowError(key, { messageKey: 'Weather layer unavailable' });
    } finally {
      b.disabled = false;
      syncRouteAvailability();
      emitLayersChanged();
    }
  };

  const closeAllLayers = async () => {
    if (closingAll) return;
    const activeKeys = items.map(([key]) => key).filter((key) => state[key]);
    if (!activeKeys.length) {
      emitLayersChanged();
      return;
    }
    closingAll = true;
    closeLayers.disabled = true;
    for (const key of activeKeys) {
      const b = buttons.get(key);
      if (b) b.disabled = true;
      try {
        await disable(key);
      } catch {
        /* keep clearing UI state even if an upstream layer throws */
      }
      state[key] = false;
      b?.setAttribute('aria-pressed', 'false');
      clearRowError(key);
      if (b && key !== 'lightning') {
        b.disabled = false;
        syncRouteAvailability();
      }
    }
    closingAll = false;
    syncRouteAvailability();
    emitLayersChanged();
  };

  const handlers = new Map();
  for (const [key] of items) {
    const b = buttons.get(key);
    if (b.disabled) continue;
    const handler = () => void onToggle(key);
    handlers.set(key, handler);
    b.addEventListener('click', handler);
  }
  closeLayers.addEventListener('click', () => void closeAllLayers());

  select.addEventListener('change', () => {
    if (state.metar) void ops.loadAirportWeather({ silent: true });
  });
  nearest.addEventListener('click', async () => {
    await ops.ensureAirports();
    const nearestHit = ops.cameraAirport();
    if (!nearestHit) {
      notify(t('Move the camera to an airport area first'));
      return;
    }
    if (nearestHit.distanceKm > NEAREST_MAX_KM) {
      notify(t('No airport within 300 km (China airport list only)'));
      return;
    }
    select.value = nearestHit.airport.icao;
    if (state.metar) void ops.loadAirportWeather({ silent: true });
  });
  frameSelect.addEventListener('change', async () => {
    if (!radar) return;
    const index = Number(frameSelect.value);
    if (!Number.isFinite(index)) return;
    await radar.setFrame(index);
    if (!radar.active) await radar.activate(index);
    state.radar = Boolean(radar.active);
    buttons.get('radar')?.setAttribute('aria-pressed', String(state.radar));
    emitLayersChanged();
  });
  opacity.addEventListener('input', () => {
    radar?.setOpacity(Number(opacity.value) / 100);
  });

  // 面板首次显示时才请求机场索引（动态 import），不占 boot。
  let airportsRequested = false;
  const observer = new MutationObserver(() => {
    if (panel.hidden) return;
    if (!airportsRequested) {
      airportsRequested = true;
      void ops.ensureAirports();
    }
    syncRouteAvailability();
    emitLayersChanged();
    void syncRadar();
  });
  observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });

  host.appendChild(panel);

  return {
    element: panel,
    toggle() {
      panel.hidden = !panel.hidden;
      return !panel.hidden;
    },
    refresh() {
      panel.setAttribute('aria-label', t('Weather station'));
      title.textContent = t('Weather station');
      close.setAttribute('aria-label', t('Close'));
      select.setAttribute('aria-label', t('Airport'));
      nearest.textContent = t('Nearest');
      closeLayers.textContent = t('Close all layers');
      airportHint.textContent = t(
        'Airport list: China only · Nearest within 300 km',
      );
      for (const group of GROUPS) {
        const head = groupTitles.get(group.id);
        if (head) head.textContent = t(group.title);
      }
      briefing
        .querySelector('.ws-empty')
        ?.replaceChildren(t('Airport weather unavailable'));
      for (const [key, label] of items) {
        const b = buttons.get(key);
        if (!b) continue;
        if (key === 'lightning') {
          b.textContent = `${t(label)} · ${t('No stable free source')}`;
          b.title = t('No stable free source');
        } else {
          b.textContent = t(label);
          b.title = t(label);
        }
      }
      syncRouteAvailability();
      radarFrameLabel.textContent = t('Frame');
      radarOpacityLabel.textContent = t('Opacity');
      for (const [key, stateErr] of rowErrorState) {
        paintRowError(
          key,
          t(stateErr.messageKey, stateErr.params),
          stateErr.level,
        );
      }
      syncRadar();
      renderHazardBriefing();
      emitLayersChanged();
    },
    get hazards() {
      return hazards;
    },
    getActiveLayerCount() {
      return Object.values(state).filter(Boolean).length;
    },
    loadAirportWeather: ops.loadAirportWeather,
    dispose() {
      routeOwnerWindow?.removeEventListener(
        'gev:awareness-subject-selected',
        resetRouteLayer,
      );
      routeOwnerWindow?.removeEventListener(
        'gev:awareness-subject-cleared',
        resetRouteLayer,
      );
      routeOwnerWindow?.removeEventListener(
        'gev:detail-enrichment',
        onDetailEnrichment,
      );
      observer.disconnect();
      clearAll();
      cameraLayer.dispose();
      weatherLayers.dispose();
      hazards?.dispose();
      for (const [key, handler] of handlers)
        buttons.get(key)?.removeEventListener('click', handler);
      select.replaceWith(select.cloneNode(true));
      panel.remove();
    },
  };
}

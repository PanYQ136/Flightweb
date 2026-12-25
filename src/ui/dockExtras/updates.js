/**
 * E-3：dockExtras 渲染更新（纯结构提取，零行为改动）。
 * 状态文案全部走 textContent，不经 innerHTML。
 */
import { getLocale } from '../../i18n/index.js';
import { summarizeBuildingsBudget } from '../../quality/buildingsBudget.js';
import { qualitySummary } from '../../quality/schema.js';

function qualityLocale() {
  const locale = getLocale();
  return locale === 'zh-CN' ? 'zh' : 'en';
}

export function createPanelUpdates({ panel, refs, viewer, t }) {
  const {
    radios,
    statusEl,
    terrainRadios,
    terrainSum,
    terrainNote,
    terrainStatus,
    buildingsToggle,
    buildingsStatus,
    buildingsTierRadios = [],
    buildingsBudgetEl,
    qualitySum,
    qualityNote,
  } = refs;

  const sourceLabel = (source) =>
    source === 'tianditu'
      ? t('Tianditu WGS84')
      : source === 'amap'
        ? t('AMap (China)')
        : source === 'esri'
          ? t('Esri (global)')
          : source === 'gibs'
            ? t('NASA GIBS')
            : source === 'ion'
              ? t('Cesium ion')
              : source;

  const ruleLabel = (reason) =>
    reason === 'user-cn'
      ? t('In China → AMap')
      : reason === 'user-abroad'
        ? t('Abroad → Esri')
        : reason === 'view-abroad'
          ? t('View abroad → Esri')
          : reason === 'view-center'
            ? t('By view center')
            : reason === 'manual'
              ? t('Manual selection')
              : reason === 'fallback'
                ? t('Fallback imagery')
                : reason === 'unavailable'
                  ? t('Source unavailable')
                  : '';

  const setStatus = (text) => {
    if (statusEl) statusEl.textContent = text;
  };

  const updateQuality = () => {
    const controller = viewer?.__quality;
    if (!controller) {
      if (qualitySum) qualitySum.textContent = '';
      if (qualityNote)
        qualityNote.textContent = t('Quality settings unavailable');
      return;
    }
    if (qualitySum) {
      qualitySum.textContent = qualitySummary(
        controller.state,
        controller.profile,
        qualityLocale(),
      );
    }
    if (qualityNote) {
      qualityNote.textContent = controller.restartRequired
        ? t('Some changes need reload')
        : t('All changes apply instantly');
    }
  };

  const terrainLabel = (mode) =>
    mode === 'off'
      ? t('Off (flat ellipsoid)')
      : mode === 'local'
        ? t('Local Fuzhou tiles')
        : mode === 'custom'
          ? t('Custom terrain URL')
          : t('Re:Earth online');

  const terrainDetail = (state) => {
    if (!state) return t('Terrain unavailable');
    if (state.status === 'loading') return t('Loading terrain…');
    if (state.status === 'error') return t('Terrain failed; kept previous');
    if (state.mode === 'off') return t('Lowest bandwidth; no relief');
    if (state.mode === 'local') {
      return t('Local tiles: 25.7–26.3N / 119.2–120.0E; flat outside');
    }
    if (state.mode === 'custom') return state.url || '';
    return t('Global 30 m DEM');
  };

  const buildingsStatusText = (controller, state) => {
    if (!controller || !state) return t('3D buildings unavailable');
    if (!state.enabled) return t('Off by default; loads on demand');
    if (state.blockedByTerrain)
      return t('Hidden on this terrain; switch to Re:Earth online to show');
    if (state.status === 'loading') return t('Loading 3D buildings…');
    if (state.status === 'error')
      return t('3D buildings failed; retry in 60 s');
    if (state.visible) return t('Re:Earth Buildings · visible');
    return t('Off by default; loads on demand');
  };

  const updateTerrain = () => {
    const controller = viewer?.__terrain;
    const state = controller?.state;
    if (!controller || !state) {
      if (terrainSum) terrainSum.textContent = '';
      if (terrainNote) terrainNote.textContent = t('Terrain unavailable');
      if (terrainStatus) terrainStatus.textContent = t('Terrain unavailable');
    } else {
      const detail = terrainDetail(state);
      if (terrainSum) {
        terrainSum.textContent = t('Current: {mode}', {
          mode: terrainLabel(state.mode),
        });
      }
      if (terrainNote) terrainNote.textContent = detail;
      if (terrainStatus) {
        terrainStatus.textContent = `${terrainLabel(state.mode)} · ${detail}`;
      }
    }
    for (const radio of terrainRadios) {
      const checked = radio.value === state?.mode;
      radio.checked = checked;
      radio.closest('label')?.classList.toggle('is-selected', checked);
    }
    const buildings = viewer?.__cityBuildings;
    const buildingsState = buildings?.state;
    if (buildingsToggle) {
      const enabled = Boolean(buildingsState?.enabled);
      buildingsToggle.disabled = !buildings;
      buildingsToggle.checked = enabled;
      buildingsToggle
        .closest('label')
        ?.classList.toggle('is-selected', enabled);
    }
    if (buildingsStatus) {
      buildingsStatus.textContent = buildingsStatusText(
        buildings,
        buildingsState,
      );
    }
    const tier = buildingsState?.tier;
    for (const radio of buildingsTierRadios) {
      const checked = radio.value === tier;
      radio.checked = checked;
      radio.disabled = !buildings;
      radio.closest('label')?.classList.toggle('is-selected', checked);
    }
    updateBuildingsBudget();
  };

  // 帧率采样订阅只刷新预算文案；面板隐藏或非地形页时不写 DOM。
  const updateBuildingsBudget = () => {
    if (!buildingsBudgetEl) return;
    if (panel && panel.hidden) return;
    const buildings = viewer?.__cityBuildings;
    const buildingsState = buildings?.state;
    buildingsBudgetEl.textContent = buildings
      ? summarizeBuildingsBudget(buildingsState?.tier, {
          measuredFps: buildingsState?.measuredFps,
          t,
        })
      : '';
  };

  const updateStatus = () => {
    const state = viewer?.__getBaseImageryState?.();
    if (!state) return;
    const loc = state.userLocation;
    const locText = loc
      ? `${state.userInChina ? t('Location: China') : t('Location: abroad')} (${loc.lat.toFixed(2)}, ${loc.lon.toFixed(2)})`
      : t('Location unavailable');
    const sourceText = t('Source: {source}', {
      source: sourceLabel(state.source),
    });
    const available = state.availableSources || [];
    const ruleText =
      state.reason === 'unavailable' &&
      state.mode === 'tianditu' &&
      !available.includes('tianditu')
        ? t('Tianditu key missing')
        : ruleLabel(state.reason);
    setStatus(`${locText} · ${sourceText}${ruleText ? ` · ${ruleText}` : ''}`);
    for (const radio of radios) {
      radio.checked = radio.value === state.mode;
      radio.disabled =
        radio.value !== 'auto' && !available.includes(radio.value);
      radio.closest('label')?.classList.toggle('is-selected', radio.checked);
    }
    const tiandituNote = panel.querySelector('[data-sp="tianditu-note"]');
    if (tiandituNote) {
      tiandituNote.textContent = available.includes('tianditu')
        ? t('National platform · WGS84 / EPSG:4326')
        : t('Tianditu key missing');
    }
  };

  return {
    setStatus,
    updateQuality,
    updateTerrain,
    updateBuildingsBudget,
    updateStatus,
  };
}

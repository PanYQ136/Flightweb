/**
 * 设置面板「高级与诊断」区：健康摘要、配置导出/导入、恢复默认、
 * 移动端渲染预设与恢复（从 dockExtras/events.js 提取）。
 */
import {
  BASEMAP_MODE_STORAGE_KEY,
  DEFAULT_BASEMAP_MODE,
} from '../../maps/imagery.js';
import {
  clearStoredCityBuildingsEnabled,
  clearStoredCityBuildingsTier,
} from '../../maps/buildings.js';

export function createConfigTools({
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
}) {
  const {
    resetAllBtn,
    exportConfigBtn,
    importConfigInput,
    mobilePresetBtn,
    restoreRenderBtn,
    healthEl,
  } = refs;
  let renderBeforeMobile = null;
  const syncPowerButtons = () => {
    const saving = Boolean(renderBeforeMobile);
    if (mobilePresetBtn) mobilePresetBtn.disabled = saving;
    if (restoreRenderBtn) restoreRenderBtn.disabled = !saving;
  };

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
    syncPowerButtons();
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

  const restoreRender = () => {
    if (!viewer) return;
    viewer.resolutionScale = renderBeforeMobile?.resolutionScale ?? 1;
    viewer.targetFrameRate = renderBeforeMobile?.targetFrameRate ?? 60;
    if (viewer.scene?.fog)
      viewer.scene.fog.enabled = renderBeforeMobile?.fog ?? true;
    renderBeforeMobile = null;
    syncPowerButtons();
  };

  const onResetAll = () => {
    if (renderBeforeMobile) restoreRender();
    qualityPageUi?.reset();
    setCheckedRadio(radios, DEFAULT_BASEMAP_MODE);
    setCheckedRadio(terrainRadios, 'off');
    clearStoredCityBuildingsEnabled();
    clearStoredCityBuildingsTier();
    setBuildingsEnabled(false, { persist: false });
    setBuildingsTier('balanced', { persist: false });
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
        buildings: Boolean(viewer?.__cityBuildings?.state?.enabled),
        buildingsTier: viewer?.__cityBuildings?.state?.tier ?? null,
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
      if (typeof payload?.buildings === 'boolean') {
        setBuildingsEnabled(payload.buildings);
      }
      if (typeof payload?.buildingsTier === 'string') {
        setBuildingsTier(payload.buildingsTier);
      }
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
    if (!viewer || renderBeforeMobile) return;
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
    if (!viewer || !renderBeforeMobile) return;
    restoreRender();
    updateAdvanced();
    notify(t('Rendering restored'));
  };

  syncPowerButtons();
  resetAllBtn?.addEventListener('click', onResetAll);
  exportConfigBtn?.addEventListener('click', onExportConfig);
  importConfigInput?.addEventListener('change', onImportConfig);
  mobilePresetBtn?.addEventListener('click', onMobilePreset);
  restoreRenderBtn?.addEventListener('click', onRestoreRender);

  return {
    updateAdvanced,
    dispose() {
      resetAllBtn?.removeEventListener('click', onResetAll);
      exportConfigBtn?.removeEventListener('click', onExportConfig);
      importConfigInput?.removeEventListener('change', onImportConfig);
      mobilePresetBtn?.removeEventListener('click', onMobilePreset);
      restoreRenderBtn?.removeEventListener('click', onRestoreRender);
      renderBeforeMobile = null;
    },
  };
}

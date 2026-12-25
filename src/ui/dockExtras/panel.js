/**
 * E-3：dockExtras 设置面板构建（纯结构提取，零行为改动）。
 * E-5：模板中所有 ${t(...)} 动态插值一律经 esc() 转义；当前词表不含
 * HTML 特殊字符，转义为无操作，渲染外观不变。
 * 4A：设置面板改为「常规 / 画质 / 地形」三 tab，删除下钻按钮与返回键。
 */
import { esc } from '../escape.js';
import {
  BUILDINGS_TIER_IDS,
  buildingsTierDetail,
  getBuildingsTier,
} from '../../quality/buildingsBudget.js';

/** 面板 HTML（独立导出便于单测断言转义行为）。 */
export function buildSettingsPanelHtml(t) {
  const buildingTierRows = BUILDINGS_TIER_IDS.map((id) => {
    const def = getBuildingsTier(id);
    return `<label class="sp-option sp-buildings-tier-option">
          <input type="radio" name="settings-buildings-tier" value="${id}" />
          <span><b data-sp="buildings-tier-${id}">${esc(t(def.labelKey))}</b><small data-sp="buildings-tier-detail-${id}">${esc(buildingsTierDetail(id, t))}</small></span>
        </label>`;
  }).join('');
  return `
    <div class="sp-head">
      <b id="settings-title">${esc(t('Map settings'))}</b>
      <button type="button" class="sp-close" aria-label="${esc(t('Close'))}">×</button>
    </div>
    <div class="sp-tabs" role="tablist" aria-label="${esc(t('Map settings'))}">
      <button type="button" class="sp-tab" id="sp-tab-general" role="tab" aria-selected="true" aria-controls="sp-main-page" tabindex="0">${esc(t('General'))}</button>
      <button type="button" class="sp-tab" id="sp-tab-quality" role="tab" aria-selected="false" aria-controls="sp-quality-page" tabindex="-1">${esc(t('Quality'))}</button>
      <button type="button" class="sp-tab" id="sp-tab-terrain" role="tab" aria-selected="false" aria-controls="sp-terrain-page" tabindex="-1">${esc(t('Terrain'))}</button>
      <span class="sp-tab-indicator" aria-hidden="true"></span>
    </div>
    <div class="sp-main-page" id="sp-main-page" role="tabpanel" aria-labelledby="sp-tab-general">
      <div class="sp-section sp-source-section">
        <div class="sp-label" data-sp="source-label">${esc(t('Map source'))}</div>
        <label class="sp-option">
          <input type="radio" name="settings-basemap" value="tianditu" />
          <span><b data-sp="tianditu-title">${esc(t('Tianditu WGS84'))}</b><small data-sp="tianditu-note">${esc(t('National platform · WGS84 / EPSG:4326'))}</small></span>
        </label>
        <label class="sp-option">
          <input type="radio" name="settings-basemap" value="auto" />
          <span><b data-sp="auto-title">${esc(t('Automatic (by location)'))}</b><small data-sp="auto-note">${esc(t('China → AMap; abroad → Esri'))}</small></span>
        </label>
        <label class="sp-option">
          <input type="radio" name="settings-basemap" value="amap" />
          <span><b data-sp="amap-title">${esc(t('AMap (China)'))}</b><small data-sp="amap-note">${esc(t('China satellite · GCJ-02'))}</small></span>
        </label>
        <label class="sp-option">
          <input type="radio" name="settings-basemap" value="esri" />
          <span><b data-sp="esri-title">${esc(t('Esri (global)'))}</b><small data-sp="esri-note">${esc(t('Global satellite · WGS-84'))}</small></span>
        </label>
        <p class="sp-source-status" role="status" aria-live="polite"></p>
      </div>
      <div class="sp-section sp-coord-section">
        <div class="sp-label" data-sp="coord-label">${esc(t('Coordinate display'))}</div>
        <label class="sp-option">
          <input type="radio" name="settings-coord-frame" value="wgs" />
          <span><b data-sp="coord-wgs-title">${esc(t('WGS84 (raw)'))}</b><small data-sp="coord-wgs-note">${esc(t('Aviation / OpenSky native coordinates'))}</small></span>
        </label>
        <label class="sp-option">
          <input type="radio" name="settings-coord-frame" value="gcj" />
          <span><b data-sp="coord-gcj-title">${esc(t('GCJ-02 (map aligned)'))}</b><small data-sp="coord-gcj-note">${esc(t('Align labels with AMap imagery inside China'))}</small></span>
        </label>
      </div>
      <details class="sp-advanced" id="sp-advanced">
          <summary>${esc(t('Advanced & diagnostics'))}</summary>
          <div class="sp-advanced-body">
            <div class="sp-advanced-actions">
              <button type="button" class="sp-action" id="sp-reset-all">${esc(t('Restore all settings'))}</button>
              <button type="button" class="sp-action" id="sp-export-config">${esc(t('Export config'))}</button>
              <label class="sp-action sp-import">${esc(t('Import config'))}<input type="file" id="sp-import-config" accept="application/json" hidden /></label>
              <button type="button" class="sp-action" id="sp-mobile-preset">${esc(t('Mobile power saving'))}</button>
              <button type="button" class="sp-action" id="sp-restore-render" disabled>${esc(t('Exit power saving'))}</button>
            </div>
            <p class="sp-health" id="sp-health" role="status" aria-live="polite">${esc(t('Data source health'))}</p>
            <p class="sp-advanced-note">${esc(t('Config export includes basemap, terrain, 3D buildings, quality and feed diagnostics; imports only known keys.'))}</p>
            <ul class="sp-shortcuts">
              <li><kbd>Esc</kbd> ${esc(t('Close overlay / stop tracking'))}</li>
              <li><kbd>⌘K</kbd> ${esc(t('Search shortcut on macOS'))}</li>
              <li><kbd>C</kbd> ${esc(t('Toggle cockpit mode'))}</li>
              <li><kbd>Shift</kbd> + ${esc(t('drag'))} ${esc(t('Free look'))}</li>
            </ul>
          </div>
        </details>
    </div>
    <div class="sp-quality-page" id="sp-quality-page" role="tabpanel" aria-labelledby="sp-tab-quality" hidden>
      <div class="sp-quality-meta">
        <span class="q-live-badge"><i aria-hidden="true"></i><span>${esc(t('Live preview'))}</span></span>
      </div>
      <p class="sp-quality-intro">${esc(t('Changes apply immediately; context items need reload'))}</p>
      <div class="sp-quality-host" id="quality-settings-host"></div>
    </div>
    <div class="sp-quality-page sp-terrain-page" id="sp-terrain-page" role="tabpanel" aria-labelledby="sp-tab-terrain" hidden>
      <p class="sp-quality-intro sp-terrain-intro">${esc(t('Takes effect immediately; local tiles cover Fuzhou only'))}</p>
      <div class="sp-section sp-terrain-options">
        <label class="sp-option">
          <input type="radio" name="settings-terrain" value="off" />
          <span><b>${esc(t('Off (flat ellipsoid)'))}</b><small>${esc(t('Lowest bandwidth; no relief'))}</small></span>
        </label>
        <label class="sp-option">
          <input type="radio" name="settings-terrain" value="reearth" />
          <span><b>${esc(t('Re:Earth online'))}</b><small>${esc(t('Global 30 m DEM; needs network'))}</small></span>
        </label>
        <label class="sp-option">
          <input type="radio" name="settings-terrain" value="local" />
          <span><b>${esc(t('Local Fuzhou tiles'))}</b><small>${esc(t('Offline 30 m; 25.7–26.3N / 119.2–120.0E only'))}</small></span>
        </label>
        <p class="sp-source-status sp-terrain-status" role="status" aria-live="polite"></p>
      </div>
      <div class="sp-section sp-buildings-section">
        <div class="sp-label" data-sp="buildings-label">${esc(t('3D buildings'))}</div>
        <label class="sp-option sp-buildings-option">
          <input type="checkbox" id="sp-buildings-toggle" />
          <span><b data-sp="buildings-title">${esc(t('Re:Earth global building models'))}</b><small data-sp="buildings-note">${esc(t('Loads on demand; needs Re:Earth online terrain'))}</small></span>
        </label>
        <p class="sp-source-status sp-buildings-status" role="status" aria-live="polite"></p>
        <div class="sp-buildings-tiers">
          <div class="sp-label" data-sp="buildings-tier-label">${esc(t('3D buildings quality'))}</div>
          ${buildingTierRows}
        </div>
        <p class="sp-source-status sp-buildings-budget" role="status" aria-live="polite"></p>
      </div>
    </div>`;
}

/** 创建面板节点并收集全部引用（4A：三 tab 结构）。 */
export function createSettingsPanel({ doc, t }) {
  const panel = doc.createElement('section');
  panel.id = 'settings-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  panel.setAttribute('aria-labelledby', 'settings-title');
  panel.innerHTML = buildSettingsPanelHtml(t);
  const refs = {
    tabs: [...panel.querySelectorAll('.sp-tab')],
    tabKeys: ['General', 'Quality', 'Terrain'],
    indicator: panel.querySelector('.sp-tab-indicator'),
    mainPage: panel.querySelector('#sp-main-page'),
    qualityPage: panel.querySelector('#sp-quality-page'),
    qualityHost: panel.querySelector('#quality-settings-host'),
    terrainPage: panel.querySelector('#sp-terrain-page'),
    terrainRadios: [
      ...panel.querySelectorAll('input[name="settings-terrain"]'),
    ],
    terrainStatus: panel.querySelector('.sp-terrain-status'),
    buildingsToggle: panel.querySelector('#sp-buildings-toggle'),
    buildingsStatus: panel.querySelector('.sp-buildings-status'),
    buildingsTierRadios: [
      ...panel.querySelectorAll('input[name="settings-buildings-tier"]'),
    ],
    buildingsBudgetEl: panel.querySelector('.sp-buildings-budget'),
    radios: [...panel.querySelectorAll('input[name="settings-basemap"]')],
    coordRadios: [
      ...panel.querySelectorAll('input[name="settings-coord-frame"]'),
    ],
    statusEl: panel.querySelector('.sp-source-status'),
    closeBtn: panel.querySelector('.sp-close'),
    qualityIntro: panel.querySelector('.sp-quality-intro'),
    terrainIntro: panel.querySelector('.sp-terrain-intro'),
    liveBadge: panel.querySelector('.q-live-badge'),
    advanced: panel.querySelector('#sp-advanced'),
    resetAllBtn: panel.querySelector('#sp-reset-all'),
    exportConfigBtn: panel.querySelector('#sp-export-config'),
    importConfigInput: panel.querySelector('#sp-import-config'),
    mobilePresetBtn: panel.querySelector('#sp-mobile-preset'),
    restoreRenderBtn: panel.querySelector('#sp-restore-render'),
    healthEl: panel.querySelector('#sp-health'),
  };
  return { panel, refs };
}

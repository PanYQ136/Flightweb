/**
 * R14/R17：底部工具条扩展（设置 / 天气），additive。
 *
 * 设置面板改为三 tab：
 *   1) 常规：天地图 WGS84 / 自动 / 高德 / Esri，定位与状态；
 *   2) 画质：由 qualitySettings.js 渲染的 11 组 Cesium 控件；
 *   3) 地形：off / Re:Earth / 本地福州切片，以及 3D 建筑开关。
 * 面板不新增定时器；定位只走浏览器官方 Geolocation API。
 *
 * 默认追加到 #command-dock 的 #dock-tabs 统一 Tab 坞；无 tabsHost 时退化为
 * 独立容器 #dock-extras（保留旧调用契约）。不改 #map-controls 三键断言。
 *
 * E-3：本文件是薄门面；面板构建 / 渲染更新 / 事件接线拆在 dockExtras/ 子目录，
 * 导出 API（createDockExtras）与行为不变。
 */
import { createToolbarButton } from './button.js';
import { notifyMapControlsToast } from './toast.js';
import { createQualitySettingsPage } from './qualitySettings.js';
import {
  BUILDINGS_TIER_IDS,
  buildingsTierDetail,
  getBuildingsTier,
} from '../quality/buildingsBudget.js';
import { createSettingsPanel } from './dockExtras/panel.js';
import { createPanelUpdates } from './dockExtras/updates.js';
import { wireDockExtrasEvents } from './dockExtras/events.js';

export function createDockExtras({
  host,
  viewer,
  doc = globalThis.document,
  t,
  tabsHost,
  flights,
  location,
}) {
  if (!host?.appendChild) return { element: null, dispose() {} };
  const root = doc.createElement('div');
  root.id = 'dock-extras';
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', t('More tools'));

  const items = [
    ['settings', 'Settings', 'Settings', '⚙', 'settings-panel'],
    ['weather', 'Weather', 'Weather', '☁', 'weather-suite'],
  ];
  const buttons = new Map();
  const labelEls = new Map();
  const handlers = new Map();
  let weatherBadge = null;
  const buttonHost = tabsHost?.appendChild ? tabsHost : root;
  for (const [key, label, shortLabel, glyph, controls] of items) {
    const b = createToolbarButton({
      doc,
      id: `dx-${key}`,
      className: 'dock-tab',
      text: '',
      label: t(label),
    });
    const icon = doc.createElement('span');
    icon.className = 'dock-tab-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = glyph;
    const labelEl = doc.createElement('span');
    labelEl.className = 'dock-tab-label';
    labelEl.textContent = t(shortLabel);
    b.append(icon, labelEl);
    if (key === 'weather') {
      weatherBadge = doc.createElement('span');
      weatherBadge.id = 'dx-weather-badge';
      weatherBadge.className = 'dock-tab-badge';
      weatherBadge.hidden = true;
      weatherBadge.setAttribute('aria-hidden', 'true');
      b.appendChild(weatherBadge);
    }
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-controls', controls);
    buttons.set(key, b);
    labelEls.set(key, labelEl);
    buttonHost.appendChild(b);
  }
  if (buttonHost === root) host.appendChild(root);

  const updateWeatherBadge = (count) => {
    if (!weatherBadge) return;
    const n = Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
    weatherBadge.hidden = n === 0;
    weatherBadge.textContent = n ? String(n) : '';
    weatherBadge.setAttribute('aria-hidden', 'true');
  };
  const onWeatherLayersChanged = (event) =>
    updateWeatherBadge(Number(event?.detail?.count) || 0);
  doc.addEventListener('weather-layers-changed', onWeatherLayersChanged);

  const notify = (msg) => notifyMapControlsToast(msg, doc);

  // ── 设置面板（地图源 + 画质二级页）────────────────────────────────
  const { panel, refs } = createSettingsPanel({ doc, t });
  host.appendChild(panel);

  const qualityPageUi = createQualitySettingsPage({
    host: refs.qualityHost,
    viewer,
    doc,
    onRestart: () => globalThis.location?.reload?.(),
  });

  const updates = createPanelUpdates({ panel, refs, viewer, t });
  const events = wireDockExtrasEvents({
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
    location,
  });

  return {
    element: tabsHost ?? root,
    refresh() {
      root.setAttribute('aria-label', t('More tools'));
      for (const [key, label, shortLabel] of items) {
        const b = buttons.get(key);
        if (b) {
          b.title = t(label);
          b.setAttribute('aria-label', t(label));
        }
        const labelEl = labelEls.get(key);
        if (labelEl) labelEl.textContent = t(shortLabel);
      }
      const setSp = (key, text) => {
        const el = panel.querySelector(`[data-sp="${key}"]`);
        if (el) el.textContent = text;
      };
      setSp('source-label', t('Map source'));
      setSp('tianditu-title', t('Tianditu WGS84'));
      setSp('tianditu-note', t('National platform · WGS84 / EPSG:4326'));
      setSp('auto-title', t('Automatic (by location)'));
      setSp('auto-note', t('China → AMap; abroad → Esri'));
      setSp('amap-title', t('AMap (China)'));
      setSp('amap-note', t('China satellite · GCJ-02'));
      setSp('esri-title', t('Esri (global)'));
      setSp('esri-note', t('Global satellite · WGS-84'));
      setSp('coord-label', t('Coordinate display'));
      setSp('coord-wgs-title', t('WGS84 (raw)'));
      setSp('coord-wgs-note', t('Aviation / OpenSky native coordinates'));
      setSp('coord-gcj-title', t('GCJ-02 (map aligned)'));
      setSp('coord-gcj-note', t('Align labels with AMap imagery inside China'));
      setSp('buildings-label', t('3D buildings'));
      setSp('buildings-title', t('Re:Earth global building models'));
      setSp(
        'buildings-note',
        t('Loads on demand; needs Re:Earth online terrain'),
      );
      setSp('buildings-tier-label', t('3D buildings quality'));
      for (const id of BUILDINGS_TIER_IDS) {
        setSp(`buildings-tier-${id}`, t(getBuildingsTier(id).labelKey));
        setSp(`buildings-tier-detail-${id}`, buildingsTierDetail(id, t));
      }
      refs.closeBtn?.setAttribute('aria-label', t('Close'));
      refs.tabs.forEach((tab, i) => {
        tab.textContent = t(refs.tabKeys[i]);
      });
      refs.qualityIntro.textContent = t(
        'Changes apply immediately; context items need reload',
      );
      refs.liveBadge?.querySelector('span')?.replaceChildren(t('Live preview'));
      refs.terrainIntro.textContent = t(
        'Takes effect immediately; local tiles cover Fuzhou only',
      );
      panel.querySelector('#settings-title').textContent = t('Map settings');
      panel.querySelector('#sp-advanced summary').textContent = t(
        'Advanced & diagnostics',
      );
      panel.querySelector('#sp-reset-all').textContent = t(
        'Restore all settings',
      );
      panel.querySelector('#sp-export-config').textContent = t('Export config');
      panel.querySelector('#sp-mobile-preset').textContent = t(
        'Mobile power saving',
      );
      panel.querySelector('#sp-restore-render').textContent =
        t('Exit power saving');
      panel.querySelector('.sp-health').textContent = t('Data source health');
      panel.querySelector('.sp-advanced-note').textContent = t(
        'Config export includes basemap, terrain, 3D buildings, quality and feed diagnostics; imports only known keys.',
      );
      updates.updateStatus();
      updates.updateQuality();
      updates.updateTerrain();
      qualityPageUi?.refresh();
      events.refreshAdvanced?.();
    },
    dispose() {
      doc.removeEventListener('weather-layers-changed', onWeatherLayersChanged);
      events.dispose();
      panel.remove();
      for (const b of buttons.values()) b.remove();
      root.remove();
    },
  };
}

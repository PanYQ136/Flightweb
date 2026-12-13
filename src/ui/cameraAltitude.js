/**
 * 右下角镜头高度读数（additive，不占既有 HUD 容器）。
 *
 * 口径：Cesium `camera.positionCartographic.height`，即 WGS84 椭球高，
 * 不是离地 AGL。读数只做展示，不拦截地图交互。
 */
import { formatNumber, onLocaleChange, t } from '../i18n/index.js';

export const CAMERA_ALTITUDE_ID = 'camera-altitude';

/** 把椭球高（米）格式化成适合 48px 竖向小卡的短读数。 */
export function formatCameraAltitude(heightM) {
  const numeric = Number(heightM);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return { value: '—', unit: '' };
  }
  const meters = Math.round(numeric);
  if (meters < 1000) {
    return {
      value: formatNumber(meters, { maximumFractionDigits: 0 }),
      unit: 'm',
    };
  }
  const km = numeric / 1000;
  const digits = km < 10 ? 2 : km < 100 ? 1 : 0;
  return {
    value: formatNumber(km, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }),
    unit: 'km',
  };
}

export function createCameraAltitude({
  viewer,
  host,
  doc = globalThis.document,
  t: translate = t,
} = {}) {
  if (!viewer || !host?.appendChild) {
    return { element: null, refresh() {}, dispose() {} };
  }

  const root = doc.createElement('div');
  root.id = CAMERA_ALTITUDE_ID;
  root.className = 'camera-altitude';
  root.setAttribute('role', 'status');
  root.setAttribute('aria-live', 'off');
  root.setAttribute('aria-atomic', 'true');

  const label = doc.createElement('span');
  label.className = 'ca-label';
  label.textContent = 'CAM';
  const value = doc.createElement('span');
  value.className = 'ca-value';
  value.textContent = '—';
  const unit = doc.createElement('span');
  unit.className = 'ca-unit';
  root.append(label, value, unit);
  host.appendChild(root);

  let lastValue = '';
  let lastUnit = '';
  const paint = (heightM) => {
    const next = formatCameraAltitude(heightM);
    if (next.value !== lastValue) {
      value.textContent = next.value;
      lastValue = next.value;
    }
    if (next.unit !== lastUnit) {
      unit.textContent = next.unit;
      lastUnit = next.unit;
    }
    root.setAttribute(
      'aria-label',
      `${translate('Camera altitude')}: ${next.value}${
        next.unit ? ` ${next.unit}` : ''
      }`,
    );
  };

  let lastPaintMs = -Infinity;
  const onPostRender = () => {
    const nowMs = performance.now();
    if (nowMs - lastPaintMs < 120) return;
    lastPaintMs = nowMs;
    try {
      paint(viewer.camera.positionCartographic.height);
    } catch {
      /* 场景重建期间相机可能尚未就绪，下一帧再试。 */
    }
  };

  const removePostRender =
    viewer.scene.postRender.addEventListener(onPostRender);
  const refresh = () => {
    root.title = translate('Camera altitude');
    root.setAttribute('aria-label', translate('Camera altitude'));
  };
  const stopLocale = onLocaleChange(refresh);
  refresh();
  onPostRender();

  return {
    element: root,
    refresh,
    dispose() {
      removePostRender();
      stopLocale();
      root.remove();
    },
  };
}

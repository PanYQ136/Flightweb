/**
 * R14：右侧竖排地图工具（放大 / 缩小 / 测距 50 km / 全屏），additive。
 *
 * 约束（遵守全部既有门禁）：
 *  - 独立容器 #map-tools，绝不塞进 #map-controls（后者被 controls 门禁硬断言
 *    buttons === 3：朝北 / 定位 / 视角）。定位已在 #map-controls 里，此处不重复。
 *  - 不新增全局定时器；测距用 Cesium 原生 ScreenSpaceEventHandler，退出即 destroy。
 *  - 坐标顺序强制核对：Cartesian3.fromDegrees(lon, lat, h)；wgsToGcj(lat, lon) 返回 [lat, lon]。
 *  - 放大/缩放到 globe 相机用 camera.zoomIn/zoomOut（原生，按距离比例）。
 *  - 全屏用宿主 documentElement.requestFullscreen，失败静默降级。
 */
import * as Cesium from 'cesium';
import { notifyMapControlsToast } from './toast.js';
import { createToolbarButton } from './button.js';

export const MEASURE_RADIUS_M = 50_000; // 50 公里档（对齐飞常准默认值）

/** 大圆距离（米）——Haversine，纯函数便于单测。 */
export function greatCircleM(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** 生成 50km 测距圆的经纬度点（WGS84，纯函数）。 */
export function measureCirclePoints(
  lat,
  lon,
  radiusM = MEASURE_RADIUS_M,
  steps = 72,
) {
  const out = [];
  const rad = Math.PI / 180;
  const latR = lat * rad;
  const lonR = lon * rad;
  const angular = radiusM / 6_371_000;
  for (let i = 0; i <= steps; i += 1) {
    const brg = (i / steps) * 2 * Math.PI;
    const la = Math.asin(
      Math.sin(latR) * Math.cos(angular) +
        Math.cos(latR) * Math.sin(angular) * Math.cos(brg),
    );
    const lo =
      lonR +
      Math.atan2(
        Math.sin(brg) * Math.sin(angular) * Math.cos(latR),
        Math.cos(angular) - Math.sin(latR) * Math.sin(la),
      );
    out.push([lo / rad, la / rad]); // [lon, lat]（与 fromDegrees 顺序一致）
  }
  return out;
}

export function createMapTools({
  viewer,
  host,
  t,
  doc = globalThis.document,
  onAirportToggle = null,
}) {
  if (!viewer || !host?.appendChild) return { element: null, dispose() {} };
  const root = doc.createElement('div');
  root.id = 'map-tools';
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', t('Map tools'));

  const mk = (id, label, glyph) =>
    createToolbarButton({
      doc,
      id,
      className: 'mc-btn mt-btn',
      text: glyph,
      label,
    });
  const zoomIn = mk('mt-zoom-in', t('Zoom in'), '+');
  const zoomOut = mk('mt-zoom-out', t('Zoom out'), '−');
  const measure = mk('mt-measure', t('Measure 50 km'), '◎');
  const airports = onAirportToggle
    ? mk('mt-airports', t('Airport layer'), '✈')
    : null;
  const fullscreen = mk('mt-fullscreen', t('Fullscreen'), '⛶');
  root.append(
    zoomIn,
    zoomOut,
    measure,
    ...(airports ? [airports] : []),
    fullscreen,
  );
  host.appendChild(root);

  const notify = (msg) => notifyMapControlsToast(msg, doc);

  const onZoomIn = () =>
    viewer.camera.zoomIn(viewer.camera.positionCartographic.height * 0.4);
  const onZoomOut = () =>
    viewer.camera.zoomOut(viewer.camera.positionCartographic.height * 0.6);

  let measureHandler = null;
  let measureEntities = [];
  const clearMeasure = () => {
    for (const e of measureEntities) viewer.entities.remove(e);
    measureEntities = [];
    if (measureHandler) measureHandler.destroy();
    measureHandler = null;
    measure.dataset.active = 'false';
    measure.setAttribute('aria-pressed', 'false');
  };
  const onMeasure = () => {
    if (measureHandler) {
      clearMeasure();
      notify(t('Measure off'));
      return;
    }
    measure.dataset.active = 'true';
    measure.setAttribute('aria-pressed', 'true');
    notify(t('Measure: click map for 50 km circle'));
    measureHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    measureHandler.setInputAction((movement) => {
      const carto = viewer.camera.pickEllipsoid(
        movement.position,
        viewer.scene.globe.ellipsoid,
      );
      if (!carto) return;
      const lon = Cesium.Math.toDegrees(carto.longitude);
      const lat = Cesium.Math.toDegrees(carto.latitude);
      const pts = measureCirclePoints(lat, lon);
      measureEntities.push(
        viewer.entities.add({
          polyline: {
            positions: Cesium.Cartesian3.fromDegreesArray(pts.flat()),
            width: 2,
            material: Cesium.Color.CYAN,
            clampToGround: true,
          },
        }),
        viewer.entities.add({
          position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
          label: {
            text: t('Radius {km} km', {
              km: Math.round(MEASURE_RADIUS_M / 1000),
            }),
            showBackground: true,
            font: '12px sans-serif',
          },
        }),
      );
      clearMeasure();
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  };

  const onFullscreen = async () => {
    try {
      if (doc.fullscreenElement) await doc.exitFullscreen();
      else
        await (doc.documentElement.requestFullscreen?.() ||
          viewer.container?.requestFullscreen?.());
    } catch {
      notify(t('Fullscreen unavailable'));
    }
  };

  const setAirportActive = (active) => {
    if (!airports) return;
    airports.dataset.active = active ? 'true' : 'false';
    airports.setAttribute('aria-pressed', active ? 'true' : 'false');
  };
  const onAirports = () => {
    const active = onAirportToggle?.();
    setAirportActive(active === true);
  };

  zoomIn.addEventListener('click', onZoomIn);
  zoomOut.addEventListener('click', onZoomOut);
  measure.addEventListener('click', onMeasure);
  airports?.addEventListener('click', onAirports);
  fullscreen.addEventListener('click', onFullscreen);

  return {
    element: root,
    setAirportActive,
    refresh() {
      root.setAttribute('aria-label', t('Map tools'));
      zoomIn.title = t('Zoom in');
      zoomOut.title = t('Zoom out');
      measure.title = t('Measure 50 km');
      if (airports) {
        airports.title = t('Airport layer');
        airports.setAttribute('aria-label', t('Airport layer'));
      }
      fullscreen.title = t('Fullscreen');
    },
    dispose() {
      clearMeasure();
      zoomIn.removeEventListener('click', onZoomIn);
      zoomOut.removeEventListener('click', onZoomOut);
      measure.removeEventListener('click', onMeasure);
      airports?.removeEventListener('click', onAirports);
      fullscreen.removeEventListener('click', onFullscreen);
      root.remove();
    },
  };
}

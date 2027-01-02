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
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  const out = [];
  const rad = Math.PI / 180;
  const lonR = lon * rad;
  const angular = radiusM / 6_371_000;
  for (let i = 0; i <= steps; i += 1) {
    const brg = (i / steps) * 2 * Math.PI;
    // 90° 极点处经线收敛（上式 0/0），夹到 89.99° 仅让极点的圆环偏移约 1km，
    // 89.5° 以内（含 89.8°）保持真实球面大圆几何，不再整体偏移 55km。
    const safeLat = Math.max(-89.99, Math.min(89.99, lat));
    const la = Math.asin(
      Math.sin(safeLat * rad) * Math.cos(angular) +
        Math.cos(safeLat * rad) * Math.sin(angular) * Math.cos(brg),
    );
    const lo =
      lonR +
      Math.atan2(
        Math.sin(brg) * Math.sin(angular) * Math.cos(safeLat * rad),
        Math.cos(angular) - Math.sin(safeLat * rad) * Math.sin(la),
      );
    let loDeg = lo / rad;
    // Keep ring continuous across the antimeridian: unwrap each vertex to the
    // nearest equivalent longitude relative to the circle centre.
    loDeg = lon + (((((loDeg - lon + 540) % 360) + 360) % 360) - 180);
    out.push([loDeg, la / rad]); // [lon, lat]（与 fromDegrees 顺序一致）
  }
  return out;
}

export function createMapTools({
  viewer,
  host,
  t,
  doc = globalThis.document,
  onAirportToggle = null,
  onThreeLabToggle = null,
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
  // 初始态就暴露切换语义，屏幕阅读器/测试不必等第一次点击才看到 aria-pressed。
  measure.setAttribute('aria-pressed', 'false');
  const airports = onAirportToggle
    ? mk('mt-airports', t('Airports & search'), '✈')
    : null;
  const threeLab = onThreeLabToggle ? mk('mt-three', t('3D Lab'), '◈') : null;
  if (threeLab) threeLab.setAttribute('aria-pressed', 'false');
  const fullscreen = mk('mt-fullscreen', t('Fullscreen'), '⛶');
  root.append(
    zoomIn,
    zoomOut,
    measure,
    ...(airports ? [airports] : []),
    ...(threeLab ? [threeLab] : []),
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
  let measureFinishing = false;
  let measureActive = false;
  const setMeasureActive = (active) => {
    measureActive = Boolean(active);
    measure.dataset.active = measureActive ? 'true' : 'false';
    measure.setAttribute('aria-pressed', measureActive ? 'true' : 'false');
    const label = t(
      measureActive
        ? 'Measure: click map, click again to cancel and clear'
        : 'Measure 50 km',
    );
    measure.title = label;
    measure.setAttribute('aria-label', label);
  };
  const clearMeasureEntities = () => {
    for (const e of measureEntities) viewer.entities.remove(e);
    measureEntities = [];
  };
  const onMeasureKeyDown = (event) => {
    if (event.key !== 'Escape' || !measureHandler) return;
    event.preventDefault();
    event.stopPropagation();
    stopMeasurePicking();
    clearMeasureEntities();
    notify(t('Measure off'));
  };
  /** Stop collecting clicks; already drawn circle/label stay on the globe. */
  const stopMeasurePicking = () => {
    if (measureHandler) measureHandler.destroy();
    measureHandler = null;
    measureFinishing = false;
    if (viewer.__mapMeasurePicking) viewer.__mapMeasurePicking = false;
    doc.removeEventListener('keydown', onMeasureKeyDown, true);
    setMeasureActive(false);
  };
  const onMeasure = () => {
    if (measureHandler) {
      stopMeasurePicking();
      clearMeasureEntities();
      notify(t('Measure off'));
      return;
    }
    // Starting a new measurement always replaces the previous circle.
    clearMeasureEntities();
    setMeasureActive(true);
    viewer.__mapMeasurePicking = true;
    doc.addEventListener('keydown', onMeasureKeyDown, true);
    notify(t('Measure: click map for 50 km circle'));
    measureHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    measureHandler.setInputAction((movement) => {
      if (measureFinishing) return;
      const cartesian = viewer.camera.pickEllipsoid(
        movement.position,
        viewer.scene.globe.ellipsoid,
      );
      // pickEllipsoid returns a world Cartesian3; convert it to cartographic
      // before reading longitude/latitude (reading .longitude directly yields
      // undefined -> NaN geometry, which crashes Cesium's render loop).
      const carto = cartesian
        ? Cesium.Cartographic.fromCartesian(cartesian)
        : null;
      if (
        !carto ||
        !Number.isFinite(carto.longitude) ||
        !Number.isFinite(carto.latitude)
      ) {
        notify(t('Please click the globe surface'));
        return;
      }
      measureFinishing = true;
      const lon = Cesium.Math.toDegrees(carto.longitude);
      const lat = Cesium.Math.toDegrees(carto.latitude);
      const pts = measureCirclePoints(lat, lon);
      clearMeasureEntities();
      measureEntities.push(
        viewer.entities.add({
          id: 'mt-measure-circle',
          polyline: {
            positions: Cesium.Cartesian3.fromDegreesArray(pts.flat()),
            width: 2,
            material: Cesium.Color.CYAN,
            clampToGround: true,
          },
        }),
        viewer.entities.add({
          id: 'mt-measure-label',
          position: Cesium.Cartesian3.fromDegrees(lon, lat, 0),
          label: {
            text: t('Radius {km} km', {
              km: Math.round(MEASURE_RADIUS_M / 1000),
            }),
            showBackground: true,
            font: '12px sans-serif',
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }),
      );
      // Keep the drawn circle/label; only exit picking mode (previously this
      // called clearMeasure(), which immediately deleted what we just added).
      stopMeasurePicking();
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
    measureHandler.setInputAction(() => {
      stopMeasurePicking();
      clearMeasureEntities();
      notify(t('Measure off'));
    }, Cesium.ScreenSpaceEventType.RIGHT_CLICK);
  };
  /** Remove entities and exit picking (toggle-off / dispose). */
  const clearMeasure = () => {
    stopMeasurePicking();
    clearMeasureEntities();
  };

  const syncFullscreen = () => {
    const active = Boolean(doc.fullscreenElement);
    const label = t(active ? 'Exit fullscreen' : 'Fullscreen');
    fullscreen.title = label;
    fullscreen.setAttribute('aria-label', label);
    fullscreen.setAttribute('aria-pressed', String(active));
    fullscreen.dataset.active = String(active);
  };
  const onFullscreen = async () => {
    try {
      if (doc.fullscreenElement) await doc.exitFullscreen();
      else
        await (doc.documentElement.requestFullscreen?.() ||
          viewer.container?.requestFullscreen?.());
    } catch {
      notify(t('Fullscreen unavailable'));
    } finally {
      // Esc / browser chrome can leave fullscreen without a click; the
      // fullscreenchange listener keeps state in sync, and immediate sync
      // covers envs where the promise settles before the event.
      syncFullscreen();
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
  const setThreeLabActive = (active) => {
    if (!threeLab) return;
    threeLab.dataset.active = active ? 'true' : 'false';
    threeLab.setAttribute('aria-pressed', active ? 'true' : 'false');
  };
  const onThreeLab = () => {
    const active = onThreeLabToggle?.();
    setThreeLabActive(active === true);
  };

  zoomIn.addEventListener('click', onZoomIn);
  zoomOut.addEventListener('click', onZoomOut);
  measure.addEventListener('click', onMeasure);
  airports?.addEventListener('click', onAirports);
  threeLab?.addEventListener('click', onThreeLab);
  fullscreen.addEventListener('click', onFullscreen);
  doc.addEventListener?.('fullscreenchange', syncFullscreen);

  return {
    element: root,
    setAirportActive,
    setThreeLabActive,
    refresh() {
      root.setAttribute('aria-label', t('Map tools'));
      zoomIn.title = t('Zoom in');
      zoomOut.title = t('Zoom out');
      zoomIn.setAttribute('aria-label', t('Zoom in'));
      zoomOut.setAttribute('aria-label', t('Zoom out'));
      measure.title = t('Measure 50 km');
      measure.setAttribute('aria-label', t('Measure 50 km'));
      if (airports) {
        airports.title = t('Airports & search');
        airports.setAttribute('aria-label', t('Airports & search'));
      }
      if (threeLab) {
        threeLab.title = t('3D Lab');
        threeLab.setAttribute('aria-label', t('3D Lab'));
      }
      setMeasureActive(measureActive);
      fullscreen.title = t('Fullscreen');
      fullscreen.setAttribute('aria-label', t('Fullscreen'));
      syncFullscreen();
    },
    dispose() {
      clearMeasure();
      zoomIn.removeEventListener('click', onZoomIn);
      zoomOut.removeEventListener('click', onZoomOut);
      measure.removeEventListener('click', onMeasure);
      airports?.removeEventListener('click', onAirports);
      threeLab?.removeEventListener('click', onThreeLab);
      fullscreen.removeEventListener('click', onFullscreen);
      doc.removeEventListener?.('fullscreenchange', syncFullscreen);
      root.remove();
    },
  };
}

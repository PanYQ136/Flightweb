/**
 * R9：独立紧凑地图工具栏（朝北 / 定位 / 视角三态）。
 * 严禁塞进 status-head（横屏 812×375 的 177px 断言已满）；挂在 #cesiumContainer
 * 内右上角。不新增全局定时器：提示条用 CSS animation + animationend 自隐。
 * 定位复用 legacyCapabilities.locateDevice() → wgsToGcj(lat, lon)（返回 [lat, lon]）
 * → Cartesian3.fromDegrees(gcjLon, gcjLat, h)（底图为高德 GCJ-02，必须纠偏）。
 * Cesium 一律模块导入：vite-plugin-cesium 只在生产产物注入全局 window.Cesium，
 * dev 下该全局不存在，globalThis.Cesium 会让定位在开发态恒失败。
 */
import * as Cesium from 'cesium';
import { wgsToGcj } from '../compat/legacyCapabilities.js';
import {
  createLocationController,
  locationErrorMessage,
} from './locationController.js';
import { safeObliquePitch } from './viewPitch.js';
import { createMapControlsToast } from './toast.js';
import { createToolbarButton } from './button.js';
import { getRenderGpuLabel } from '../data/renderGpu.js';

const VIEWS = ['topdown', 'oblique', 'follow'];

export function createMapControls({
  viewer,
  host,
  getTrackedId,
  flights,
  t,
  gpuLabel,
  location: sharedLocation,
}) {
  const ownsLocation = !sharedLocation;
  const location = sharedLocation || createLocationController({ viewer });
  const root = document.createElement('div');
  root.id = 'map-controls';
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', t('Map controls'));

  const toast = createMapControlsToast();
  const notify = toast.notify;

  // R11 had appended this badge after an async renderGpu import, shifting the
  // right-aligned toolbar left by ~222px (CLS 0.0147). Build it in the same
  // synchronous frame as the toolbar and only update its text afterwards.
  const renderGpuLabel =
    gpuLabel !== undefined ? gpuLabel : getRenderGpuLabel(viewer);
  const gpuBadge = document.createElement('span');
  gpuBadge.id = 'gpu-label';
  const paintGpuBadge = () => {
    gpuBadge.textContent = `${t('High performance')} · ${
      renderGpuLabel || t('GPU model unreadable')
    }`;
    gpuBadge.title = gpuBadge.textContent;
  };
  paintGpuBadge();

  const mkBtn = (id, label) =>
    createToolbarButton({ id, className: 'mc-btn', text: label, label });
  const northBtn = mkBtn('mc-north', t('North up'));
  const locateBtn = mkBtn('mc-locate', t('Locate me'));
  const viewBtn = mkBtn('mc-view', t('View: top-down'));
  root.append(gpuBadge, northBtn, locateBtn, viewBtn);
  host.appendChild(root);
  // P1-2：提示条改为 body 级浮层。留在 #map-controls 内时它没有独立 z-index，
  // 会被后挂载的 #map-tools / 详情卡盖住（三视口实测均被覆盖）。
  (document.body || host).appendChild(toast.element);

  let viewIdx = 0;
  // Keep the entity across a temporary camera detach so "follow" can reattach
  // without clearing a selection the user still has in the detail card.
  let lastFollowEntity = null;

  const trackedTag = (entity) =>
    typeof entity?.gevTrackedId === 'string' ? entity.gevTrackedId : null;
  const idFromTag = (tag) => {
    if (!tag) return null;
    const colon = tag.indexOf(':');
    return colon >= 0 ? tag.slice(colon + 1) : tag;
  };
  const currentEntity = () => {
    const entity = viewer.trackedEntity;
    return entity && trackedTag(entity) ? entity : null;
  };
  const entityForFlight = (id) =>
    id
      ? (viewer.entities.values.find(
          (e) => e.gevTrackedId === `flights:${id}`,
        ) ?? null)
      : null;
  const hasEntity = (entity) =>
    !!entity &&
    (viewer.entities.contains?.(entity) ||
      viewer.entities.values.includes(entity));

  /**
   * Reattach an existing tracked entity and, for a flights contact, reapply
   * the canonical EntityView frame. This mirrors `refocusTrackedById`; the
   * camera stays owned by the layer rather than becoming a second writer here.
   */
  const attachFollow = (entity) => {
    if (!entity || !hasEntity(entity)) return false;
    viewer.camera.cancelFlight();
    viewer.trackedEntity = entity;
    lastFollowEntity = entity;
    const tag = trackedTag(entity);
    const id = idFromTag(tag);
    if (tag?.startsWith('flights:') && id) {
      flights?.refocusTrackedById?.(id, { origin: 'user' });
    }
    viewer.scene?.requestRender?.();
    return true;
  };

  /** Leave Cesium's EntityView camera without clearing the selected contact. */
  const detachFollow = () => {
    if (viewer.trackedEntity) {
      lastFollowEntity = viewer.trackedEntity;
      viewer.trackedEntity = null;
      viewer.scene?.requestRender?.();
    }
  };

  /**
   * "Nearest aircraft" reference point: the current map-center point on the
   * ellipsoid. `pickEllipsoid` is Cesium's official screen→globe query; the
   * camera-position fallback keeps the control usable when the center ray
   * misses the globe (horizon / space view).
   */
  const currentHere = () => {
    const canvas = viewer.scene?.canvas;
    const width = canvas?.clientWidth || canvas?.width || 0;
    const height = canvas?.clientHeight || canvas?.height || 0;
    if (width > 0 && height > 0) {
      const center = new Cesium.Cartesian2(width / 2, height / 2);
      const hit = viewer.camera.pickEllipsoid(center, Cesium.Ellipsoid.WGS84);
      if (hit) return hit;
    }
    const carto = viewer.camera.positionCartographic;
    return carto
      ? Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, 0)
      : null;
  };

  const nearestAirborne = () => {
    const here = currentHere();
    if (!here || typeof flights?.getNearby !== 'function') return null;
    const nearby = flights.getNearby(here, Number.POSITIVE_INFINITY, 50) || [];
    return (
      nearby.find((r) => !Number.isFinite(r.altitudeM) || r.altitudeM > 0) ??
      nearby[0] ??
      null
    );
  };

  const followSelected = () => {
    const live = currentEntity();
    if (live) return attachFollow(live);

    const id = getTrackedId?.() || null;
    if (id) {
      const entity = entityForFlight(id);
      if (entity) return attachFollow(entity);
      // The layer still owns the selection but its tracking entity is gone.
      // `trackById` is idempotent; after it returns, find the rebuilt entity.
      if (flights?.trackById?.(id, { origin: 'user' })) {
        const rebuilt = entityForFlight(id) || currentEntity();
        return rebuilt ? attachFollow(rebuilt) : false;
      }
    }

    // A selection from another layer (e.g. a vessel) survives a temporary
    // detach only as this entity; use it if it is still in the collection.
    if (lastFollowEntity && hasEntity(lastFollowEntity)) {
      return attachFollow(lastFollowEntity);
    }
    return false;
  };

  const followNearest = () => {
    const near = nearestAirborne();
    if (!near?.icao24 || !flights?.trackById) {
      notify(t('The nearest airborne aircraft could not be selected'));
      return false;
    }
    const ok = flights.trackById(near.icao24, { origin: 'user' });
    if (!ok) {
      notify(t('The nearest airborne aircraft could not be selected'));
      return false;
    }
    // `trackById` synchronously creates the entity and attaches EntityView.
    lastFollowEntity = currentEntity() || entityForFlight(near.icao24);
    viewer.scene?.requestRender?.();
    return true;
  };

  /** A live selection wins; otherwise follow the nearest airborne contact. */
  const enterFollow = () => followSelected() || followNearest();

  const applyViewLabel = () => {
    const key =
      viewIdx === 0
        ? 'View: top-down'
        : viewIdx === 1
          ? 'View: oblique'
          : 'View: follow';
    viewBtn.textContent = t(key);
    viewBtn.title = t(key);
    viewBtn.setAttribute('aria-label', t(key));
    viewBtn.dataset.view = VIEWS[viewIdx];
  };
  applyViewLabel();

  const applyTopDown = (cam) => {
    cam.flyTo({
      destination: cam.positionWC,
      orientation: { heading: cam.heading, pitch: -Math.PI / 2, roll: 0 },
      duration: 0.3,
    });
  };

  const applyOblique = (cam) => {
    // 固定 −45° 在 12,000 km 高度会把整个地球甩出画面（地球只占天底两侧约
    // 20°）→ 黑屏。按当前高度取"视线中心仍落在地面"的俯仰角（见 viewPitch.js）。
    cam.flyTo({
      destination: cam.positionWC,
      orientation: {
        heading: cam.heading,
        pitch: safeObliquePitch(cam.positionCartographic?.height),
        roll: 0,
      },
      duration: 0.3,
    });
  };

  /** Keep the label honest when selection happens outside this button
   *  (clicking a plane, voice/search tracking, Escape). The label now shows
   *  the ACTIVE mode; leaving follow detaches EntityView first, so a still-
   *  selected contact in top-down must not flip the label back to follow. */
  const syncFromTracking = (event) => {
    if (currentEntity()) {
      if (viewIdx !== 2) {
        viewIdx = 2;
        applyViewLabel();
      }
    } else if (viewIdx === 2) {
      // Selection cleared while following: EntityView releases in place, but
      // the camera pitch is still whatever the follow left. Re-apply top-down
      // so the label and the camera agree.
      viewIdx = 0;
      applyViewLabel();
      applyTopDown(viewer.camera);
    }
    // A real deselection must also drop the detached entity used to survive a
    // deliberate top-down/oblique detach, otherwise a later "follow" would
    // resurrect a contact the user already cleared.
    if (
      !currentEntity() &&
      (event?.type === 'gev:awareness-subject-cleared' ||
        event?.type === 'gev:entity-selection-cleared')
    ) {
      lastFollowEntity = null;
    }
  };
  const onAwareness = (event) => syncFromTracking(event);
  onAwareness();

  const onNorth = () => {
    const cam = viewer.camera;
    cam.flyTo({
      destination: cam.positionWC,
      orientation: { heading: 0, pitch: cam.pitch, roll: 0 },
      duration: 0.3,
    });
  };

  const unsubscribeLocation = location.subscribe(({ locating }) => {
    locateBtn.disabled = Boolean(locating);
  });

  const onLocate = async () => {
    locateBtn.disabled = true;
    const result = await location.locate({ force: true });
    if (result?.cancelled) return;
    if (result?.ok) {
      const pos = result.pos;
      const [gLat, gLon] = wgsToGcj(pos.lat, pos.lon);
      const h = viewer.camera.positionCartographic?.height ?? 20000;
      viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(gLon, gLat, h),
        duration: 0.8,
      });
      notify(
        t('Located: accuracy {m} m', { m: Math.round(pos.accuracy || 0) }),
      );
    } else {
      notify(locationErrorMessage(result?.error, t));
    }
    locateBtn.disabled = Boolean(location.isLocating());
  };

  const onView = () => {
    // The button label is the ACTIVE view, not the next action. A click
    // advances exactly one state, so a label never lies about what the camera
    // is doing (the old code applied the previous mode then relabeled to the
    // next one, making "follow" re-enter a stale tracked entity).
    const nextIdx = (viewIdx + 1) % VIEWS.length;
    if (nextIdx === 0) {
      detachFollow();
      applyTopDown(viewer.camera);
      viewIdx = 0;
      applyViewLabel();
      return;
    }
    if (nextIdx === 1) {
      detachFollow();
      applyOblique(viewer.camera);
      viewIdx = 1;
      applyViewLabel();
      return;
    }
    if (!enterFollow()) {
      // No usable aircraft: stay in the current view and keep the label honest.
      return;
    }
    viewIdx = 2;
    applyViewLabel();
  };

  northBtn.addEventListener('click', onNorth);
  locateBtn.addEventListener('click', onLocate);
  viewBtn.addEventListener('click', onView);

  const awarenessTypes = [
    'gev:awareness-subject-selected',
    'gev:awareness-subject-cleared',
    'gev:entity-selection-cleared',
  ];
  if (typeof window !== 'undefined' && window.addEventListener) {
    for (const type of awarenessTypes)
      window.addEventListener(type, onAwareness);
  }

  return {
    element: root,
    renderGpuLabel,
    /** 语言切换后重刷文案（不重建 DOM、不新增监听）。 */
    refresh() {
      northBtn.textContent = t('North up');
      northBtn.title = t('North up');
      locateBtn.textContent = t('Locate me');
      locateBtn.title = t('Locate me');
      root.setAttribute('aria-label', t('Map controls'));
      paintGpuBadge();
      applyViewLabel();
    },
    dispose() {
      northBtn.removeEventListener('click', onNorth);
      locateBtn.removeEventListener('click', onLocate);
      viewBtn.removeEventListener('click', onView);
      if (typeof window !== 'undefined' && window.removeEventListener) {
        for (const type of awarenessTypes)
          window.removeEventListener(type, onAwareness);
      }
      unsubscribeLocation();
      if (ownsLocation) location.dispose();
      toast.dispose();
      root.remove();
    },
  };
}

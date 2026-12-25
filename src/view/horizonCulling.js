/**
 * 数据点图层的地平线背面剔除（与机场图层同一套算法）。
 *
 * 这些图层为了贴地常显设置了 disableDepthTestDistance: Infinity，Cesium 会跳过
 * 深度比较；若不额外剔除，地球背面的点/标签/多边形会穿透地球画到正面。这里
 * 沿用机场层的做法：用「相机位置 − 点位置」与「点处 WGS84 地表法线」点积判断
 * 是否位于朝向相机的半球，在 scene.preRender 中按需切换 entity.show。
 */
import * as Cesium from 'cesium';

/**
 * 点是否位于朝向相机的半球。
 *
 * 点 P 在地表、N 为 P 处的地表法线。相机 C 位于 P 的局部切平面上方时
 * (C-P)·N > 0；背面或越过地平线时为负。只做点积，不依赖私有 Cesium API。
 *
 * @param {{x:number,y:number,z:number}} cameraPosition
 * @param {{x:number,y:number,z:number}} pointPosition
 * @param {{x:number,y:number,z:number}} surfaceNormal
 * @returns {boolean}
 */
export function isPointVisibleFromCamera(
  cameraPosition,
  pointPosition,
  surfaceNormal,
) {
  if (!cameraPosition || !pointPosition || !surfaceNormal) return true;
  const dx = cameraPosition.x - pointPosition.x;
  const dy = cameraPosition.y - pointPosition.y;
  const dz = cameraPosition.z - pointPosition.z;
  return dx * surfaceNormal.x + dy * surfaceNormal.y + dz * surfaceNormal.z > 0;
}

/**
 * 为 Entity 图层创建地平线剔除器。
 *
 * 每个 entity 注册时记录其位置与地表法线；相机位置变化时在 preRender 里逐点
 * 切换 entity.show（点、标签、多边形一起显隐）。相机未移动时短路，不重复计算。
 *
 * @param {{ viewer?: object }} [options]
 */
export function createEntityHorizonCuller({ viewer } = {}) {
  /** @type {Map<object, { entity: object, position: object, normal: object }>} */
  const records = new Map();
  let updater = null;
  let lastCameraPosition = null;

  const cameraPosition = () => viewer?.camera?.positionWC || null;

  function update({ force = false, requestRender = false } = {}) {
    if (!records.size) return false;
    const camera = cameraPosition();
    if (!camera) return false;
    if (
      !force &&
      lastCameraPosition &&
      Cesium.Cartesian3.equals(camera, lastCameraPosition)
    ) {
      return false;
    }
    if (!lastCameraPosition) lastCameraPosition = new Cesium.Cartesian3();
    Cesium.Cartesian3.clone(camera, lastCameraPosition);

    let changed = false;
    for (const record of records.values()) {
      const visible = isPointVisibleFromCamera(
        camera,
        record.position,
        record.normal,
      );
      if (record.entity.show !== visible) {
        record.entity.show = visible;
        changed = true;
      }
    }
    if (changed && requestRender) viewer?.scene?.requestRender?.();
    return changed;
  }

  function attach() {
    if (updater || !viewer?.scene?.preRender?.addEventListener) return;
    updater = () => update();
    viewer.scene.preRender.addEventListener(updater);
  }

  function detach() {
    if (!updater) return;
    viewer?.scene?.preRender?.removeEventListener?.(updater);
    updater = null;
    lastCameraPosition = null;
  }

  function add(entity, position) {
    if (!entity || !position) return null;
    const normal = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(
      position,
      new Cesium.Cartesian3(),
    );
    records.set(entity, { entity, position, normal });
    attach();
    return entity;
  }

  function remove(entity) {
    records.delete(entity);
    if (!records.size) detach();
  }

  function clear() {
    records.clear();
    detach();
  }

  /** 立即按当前相机重新计算一次（批量新增实体后调用）。 */
  function refresh() {
    return update({ force: true, requestRender: true });
  }

  return {
    add,
    remove,
    clear,
    refresh,
    update,
    attach,
    detach,
    destroy: clear,
    size: () => records.size,
  };
}

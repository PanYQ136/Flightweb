import * as Cesium from 'cesium';

export function createController({
  flightState,
  services,
  parts,
  layer,
  resolveAsset,
}) {
  function _abortActiveUpdates() {
    for (const controller of flightState.store.feed._activeUpdateControllers)
      controller.abort();
    flightState.store.feed._activeUpdateControllers.clear();
  }

  function _flightQuery(viewer) {
    const cartographic = viewer?.camera?.positionCartographic;
    // 被跟踪的一架随查询一起上送：服务端据此走免费区域单机补数，
    // 主链 TTL 拉到 90/300 s 时它仍按拍刷新（server/.../trackedTarget.js）。
    const tracked = flightState.tracking.icao;
    return cartographic
      ? {
          latitude: Cesium.Math.toDegrees(cartographic.latitude),
          longitude: Cesium.Math.toDegrees(cartographic.longitude),
          height: cartographic.height,
          ...(tracked ? { track: tracked } : {}),
        }
      : {};
  }
  return { _abortActiveUpdates, _flightQuery };
}

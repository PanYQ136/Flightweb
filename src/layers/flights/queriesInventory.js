/**
 * 查询层里与渲染/快照直接绑定的只读检查面（R-4）。
 * 不持有状态，只把 flightState / parts 的现有能力投影成验证接口。
 */
export function createInventoryQueries({ flightState, parts }) {
  return {
    /** Loaded 3D models (see rendering.modelInventory) — verification surface. */
    getModelInventory() {
      return parts.rendering.modelInventory();
    },

    /**
     * Verification surface: every record in the current snapshot, independent of
     * viewport culling. getNearby only walks rendered billboards, so a global
     * 320-aircraft demo fleet can shrink to a few dozen when the camera is tight.
     */
    getAllContacts() {
      const out = [];
      for (const [icao24, info] of flightState.store.records.data) {
        out.push({
          icao24,
          callsign: info?.callsign?.trim() || null,
          typeCode: info?.typeCode ?? null,
          latitude: Number.isFinite(info?.rawLat) ? info.rawLat : null,
          longitude: Number.isFinite(info?.rawLon) ? info.rawLon : null,
          onGround: info?.onGround === true,
        });
      }
      return out;
    },
  };
}

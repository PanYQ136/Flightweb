/**
 * 灾害图层组合器：把 hazardLayers（地震/SIGMET）与 osirisLayers（火点/警报/
 * 断网/空间天气/Sentinel）合并为天气台使用的统一控制器（接口一致）。
 */
export function createHazardLayersComposite(sources = []) {
  const list = (Array.isArray(sources) ? sources : []).filter(Boolean);
  const ownerOf = (key) => {
    for (const source of list) {
      const state = source.getState?.();
      if (state && Object.hasOwn(state, key)) return source;
    }
    return null;
  };
  return {
    async enable(key) {
      const source = ownerOf(key);
      if (!source) throw new Error(`Unknown hazard layer: ${key}`);
      return source.enable(key);
    },
    disable(key) {
      ownerOf(key)?.disable(key);
    },
    dispose() {
      for (const source of list) source.dispose?.();
    },
    getState() {
      return Object.assign(
        {},
        ...list.map((source) => source.getState?.() || {}),
      );
    },
    getActiveCount() {
      return list.reduce(
        (n, source) => n + (source.getActiveCount?.() || 0),
        0,
      );
    },
    getEntityCounts() {
      return Object.assign(
        {},
        ...list.map((source) => source.getEntityCounts?.() || {}),
      );
    },
    isActive(key) {
      return Boolean(ownerOf(key)?.isActive?.(key));
    },
  };
}

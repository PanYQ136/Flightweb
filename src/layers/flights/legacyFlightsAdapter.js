/**
 * Compatibility boundary for the old flat flights API.
 *
 * This is deliberately the only place that flattens query methods. The core
 * facade stays nested; window.__flights and existing verify scripts keep the
 * old shape until the 13-query migration is complete.
 */
export function createLegacyFlightsAdapter(facade) {
  const legacy = Object.assign({}, facade.queries, {
    setSource: facade.setSource,
    init: facade.init,
    update: facade.update,
    enable: facade.enable,
    disable: facade.disable,
    destroy: facade.destroy,
    queries: facade.queries,
  });

  Object.defineProperty(legacy, 'testing', {
    value: facade.testing,
    enumerable: false,
  });

  Object.defineProperty(legacy, 'source', {
    enumerable: true,
    configurable: true,
    get: () => facade.source,
    set: (value) => {
      facade.source = value;
    },
  });

  Object.defineProperty(legacy, 'queries', {
    value: facade.queries,
    enumerable: false,
  });

  return legacy;
}

/**
 * Explicit core facade for a civil-flight layer.
 *
 * The layer no longer exposes its internals by Object.assign-ing every part's
 * methods onto one object. New code talks to this facade; the legacy flat
 * window.__flights surface is produced by legacyFlightsAdapter.js.
 */
export function createFlightsFacade({
  lifecycle,
  ingestion,
  queries,
  testing,
  sourceRef,
}) {
  const facade = {
    id: queries.methods.id,
    name: queries.methods.name,
    icon: queries.methods.icon,
    updateInterval: queries.methods.updateInterval,
    queries: queries.methods,
    testing,
  };

  Object.defineProperty(facade, 'source', {
    enumerable: true,
    configurable: true,
    get: () => sourceRef.current,
    set: (value) => {
      sourceRef.current = value;
    },
  });

  facade.setSource = (...args) =>
    lifecycle.methods.setSource.apply(facade, args);
  facade.init = lifecycle.methods.init;
  facade.enable = lifecycle.methods.enable;
  facade.disable = lifecycle.methods.disable;
  facade.destroy = lifecycle.methods.destroy;
  facade.update = ingestion.methods.update;

  return facade;
}

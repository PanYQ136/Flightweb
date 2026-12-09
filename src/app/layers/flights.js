import { createCivilFlightLayer } from '../../layers/flights/index.js';
import { createCesiumSceneServices } from './services.js';

/** Construct one layer using the application scene owners and a supplied source. */
export function createApplicationFlights({
  surface,
  source,
  militaryRegistry,
  resolveAsset = (url) =>
    `${import.meta.env?.BASE_URL || '/'}${url.replace(/^\//, '')}`,
}) {
  return createCivilFlightLayer({
    source,
    resolveAsset,
    services: createCesiumSceneServices({ surface, militaryRegistry }),
  });
}

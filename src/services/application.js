import { createOverpassFeatureSource } from '../sources/overpassFeatures.js';
import { FEATURE_SOURCE_METHODS } from '../sources/featureSource.js';
import { createSourceSlot } from '../sources/sourceSlot.js';
import { createApplicationRequestServices } from './requests.js';

// Compatibility owners are page-scoped, like the viewer and its layer registry.
const defaults = createApplicationRequestServices();
const slots = Object.fromEntries(
  Object.entries({
    boundaries: ['query'],
    terrain: ['getHeights'],
    regional: ['getBrief'],
    weather: ['getConditions'],
    summary: ['summarize'],
  }).map(([name, methods]) => [
    name,
    createSourceSlot(defaults[name], methods, `${name} service`),
  ]),
);
slots.features = createSourceSlot(
  createOverpassFeatureSource({ boundarySource: slots.boundaries.source }),
  FEATURE_SOURCE_METHODS,
  'features service',
);
export const applicationServices = Object.freeze(
  Object.fromEntries(
    Object.entries(slots).map(([name, slot]) => [name, slot.source]),
  ),
);

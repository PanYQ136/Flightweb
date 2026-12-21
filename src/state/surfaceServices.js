// @ts-check
import * as terrain from './terrainHeights.js';
import * as groundFloor from '../geo/groundFloor.js';
import * as meshFloor from '../geo/meshFloorSampler.js';
import * as groundSnap from '../geo/groundSnap.js';
import * as anchors from '../data/fireAnchors.js';
/** Default scene services for direct data-module compatibility callers. */
export const defaultSurface = Object.freeze({
  terrain,
  groundFloor,
  meshFloor,
  groundSnap,
  anchors,
});

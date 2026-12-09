/**
 * @module worldOverlay
 * @description Shared screen-space renderer/scheduler for world-anchored
 * labels and cards. Sources own data, business rules, and bounded candidate
 * generation; this host owns projection, final placement, paint, and hits.
 *
 * Thin facade over the extracted submodules in `./worldOverlay/`:
 * - state.js      central mutable host state container
 * - host.js       DOM/canvas wiring and frame invalidation
 * - accessible.js accessible action mirror bus
 * - cohorts.js    source registry, normalization, bounded cohorts
 * - activity.js   paint-work and animation activity probes
 * - occluders.js  UI exclusion inventory and observers
 * - paint.js      projection/solve/paint frame pipeline and read surfaces
 * - lifecycle.js  singleton init/destroy
 *
 * The public export surface below is stable; other trees import it.
 */

/** @typedef {{x:number,y:number,w:number,h:number}} OverlayRect */
/**
 * @typedef {object} WorldOverlayEntry
 * @property {string} id Stable identity within the source.
 * @property {string} source Owning source id.
 * @property {Cesium.Cartesian3|function():Cesium.Cartesian3} position
 * @property {'label'|'track'|'card'|'thumbnail'|'selected'|'tracked'} variant
 * @property {string} [accessibilityLabel] Accessible name for an actionable card.
 * @property {function():*} [activate] Keyboard/assistive activation callback.
 */
/**
 * @typedef {object} WorldOverlaySourceOptions
 * @property {boolean} [visible=true]
 * @property {boolean} [hideInCockpit=false]
 * @property {number} [alpha=1]
 * @property {number} [cohortLimit=256] Ambient surplus retained per domain.
 * @property {number} [collisionCapacity=96] Shared domain paint budget.
 * @property {number} [maxVisible=Infinity] Source ceiling within a shared domain.
 * @property {boolean} [moving=false] Enables bounded interval re-solves.
 * @property {number} [solveIntervalMs=125]
 */

export {
  paintLaneForOverlayEntry,
  normalizeOverlayEntry,
  selectBoundedOverlayCohort,
  setOverlayEntries,
  upsertOverlayEntry,
  removeOverlayEntry,
  clearOverlaySource,
  setOverlaySourceVisible,
} from './worldOverlay/cohorts.js';

export {
  getOverlayPaintRect,
  hitTestWorldOverlay,
  getWorldOverlayDiagnostics,
  isOverlayPointVisible,
} from './worldOverlay/paint.js';

export {
  subscribeWorldOverlayActions,
  activateWorldOverlayAction,
} from './worldOverlay/accessible.js';

export {
  initWorldOverlay,
  destroyWorldOverlay,
} from './worldOverlay/lifecycle.js';

export {
  AMBIENT_CARD_COLLISION_CAPACITY,
  WORLD_OVERLAY_PAINT_LANES,
  WORLD_OVERLAY_OCCLUDER_SELECTORS,
} from './worldOverlayPrimitives.js';

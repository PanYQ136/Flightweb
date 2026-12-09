import { createFlightStore } from './state/flightStore.js';
import { createEnrichmentQueue } from './state/enrichmentQueue.js';
import { createFleetViewState } from './state/fleetViewState.js';
import { createTrackingSession } from './state/trackingSession.js';
import * as Cesium from 'cesium';
import { ENRICH_AMBIENT_BUDGET_CEIL } from './policy.js';

export function createFlightState({ source, services }) {
  const { createGroundSnap } = services.terrain.groundSnap;
  const flightState = { lifetime: new AbortController() };
  flightState.store = createFlightStore({ source, services });
  flightState.fleetView = createFleetViewState();
  flightState.tracking = createTrackingSession();

  /** One-shot cached tile-skin heights for MODELED grounded planes (see groundSnap.js). */
  flightState._groundSnap = createGroundSnap();

  flightState._scratchGroundCarto = new Cesium.Cartographic();

  flightState._scratchGroundPos = new Cesium.Cartesian3();

  /** Per-frame model scratch reused by motion; kept local to this layer. */
  flightState._scratchModelHpr = new Cesium.HeadingPitchRoll(0, 0, 0);

  flightState._scratchModelMtx = new Cesium.Matrix4();

  flightState._scratchModelBS = new Cesium.BoundingSphere(
    new Cesium.Cartesian3(),
    1.0,
  );

  /** DEV-only explicit-position contacts used by qa-focus-evidence.mjs. */
  flightState._focusEvidenceIds = new Set();

  /** @type {Cesium.ScreenSpaceEventHandler|null} Click handler on the scene canvas */
  flightState._clickHandler = null;

  /** @type {Cesium.Viewer|null} Cached viewer reference */
  flightState._viewer = null;

  /** Cockpit presentation switches ambient AIR contacts between near aircraft and far dots. */
  flightState._cockpitContactMode = false;

  /** AIR contacts inside the selected Display range; independent from model admission/load/cap. */
  flightState._cockpitNearContacts = new Set();

  /** Normalized ICAO24 of the active Cockpit subject, omitted from detection candidates. */
  flightState._cockpitSubjectId = null;

  /** @type {((event: CustomEvent) => void)|null} */
  flightState._cockpitModeListener = null;

  /** @type {number} Epoch ms of the last fleet dead-reckoning pass */
  flightState._lastFleetTickMs = 0;

  /** @type {string} Camera pose signature at the last rotation pass */
  flightState._lastCamPoseSig = '';

  /** @type {number} Epoch ms of the last full rotation pass */
  flightState._lastRotPassMs = 0;

  /** @type {Cesium.Event.RemoveCallback|null} preRender listener disposer */
  flightState._preRenderRemove = null;

  /** @type {Cesium.Event.RemoveCallback|null} camera.moveEnd listener disposer (arrival rotation pass) */
  flightState._moveEndRemove = null;

  // ---------------------------------------------------------------------------
  // Scratch (reusable) variables — avoid per-frame heap allocation
  // ---------------------------------------------------------------------------

  flightState._scratchOffset = new Cesium.Cartesian3();

  flightState._scratchCarto = new Cesium.Cartographic();

  flightState._scratchArc = { east: 0, north: 0, endCourseDeg: 0 };

  flightState._scratchRenderTime = new Cesium.JulianDate();

  flightState._scratchFleetRenderTime = new Cesium.JulianDate();

  flightState._scratchFleetPos = new Cesium.Cartesian3();

  flightState._scratchSonarScreen = new Cesium.Cartesian2();

  flightState._scratchDrRaw = new Cesium.Cartesian3();

  flightState._scratchWarmupTime = new Cesium.JulianDate();

  // `now()` allocates a fresh JulianDate on every call; warm-up checks run per
  // frame for the tracked contact, so reuse one scratch instance.
  flightState._scratchWarmupNow = new Cesium.JulianDate();

  // ---------------------------------------------------------------------------
  // Per-frame cache for the tracked entity's dead-reckoned position.
  // The position, alignedAxis, and rotation CallbackProperties all fire each
  // render frame; caching avoids running _deadReckon three times.
  // ---------------------------------------------------------------------------

  /** @type {Cesium.Cartesian3|null} */

  flightState._cachedDRPosition = null;

  /** @type {number} Frame number for which _cachedDRPosition is valid */

  flightState._cachedDRFrame = -1;

  /** Course (deg) of the position `_deadReckon` most recently returned — set on
   *  every branch of `_deadReckon`, read IMMEDIATELY by the caller (same
   *  synchronous flow; module-scratch idiom, like the Cartesian scratches). */

  flightState._drCourseDeg = null;

  /** Sibling scratches of _drCourseDeg: the displayed ground speed of the motion
   *  `_deadReckon` just returned, and whether that motion is too slow for ANY
   *  course source to be trusted (hover/GPS drift — consumers HOLD their
   *  previous display course instead of chasing noise). */

  flightState._drSpeedMps = null;

  flightState._drCourseHold = false;

  /** Sibling scratch: whether the position `_deadReckon` just returned came from
   *  EXTRAPOLATION (coasting past the newest fix, or the pre-history warm-up)
   *  rather than interpolation between two known fixes. The display-floor
   *  corridor needs it — an interpolating contact is walking TOWARD its newest
   *  fix, a coasting one is walking AWAY from it along its course, and warming
   *  the wrong end leaves a coaster permanently ahead of its floor data. */

  flightState._drExtrapolating = false;

  /** Frame-cached course for the tracked aircraft (sibling of _cachedDRPosition). */

  flightState._cachedDRCourse = null;

  /** Frame-cached siblings of _cachedDRCourse (same discipline). */

  flightState._cachedDRSpeedMps = null;

  flightState._cachedDRHold = false;

  /** Wall-clock of the tracked course limiter's last advance (dt source only —
   *  the course VALUE lives in the shared per-icao _displayCourse map below). */

  /** Per-aircraft smoothed display course — the SINGLE source of truth for the
   *  nose direction an aircraft displays. The fleet pass reads/writes it at
   *  tick cadence for untracked planes; _trackedDisplayCourse reads/writes the
   *  SAME entry per frame for the tracked plane (the fleet pass skips the
   *  tracked icao, so exactly one writer owns an entry at a time). Sharing the
   *  entry — including its slew state — is what makes the tracked↔fleet
   *  handoff seamless (2026-07-03 field fix: separate states froze the fleet
   *  entry while tracked, so clicking / un-clicking a 65 kt helicopter FLIPPED
   *  its nose — "looks like it's going in reverse"). */

  /** Owner for enrichment queue, token bucket and drip timer. */
  flightState.enrichment = createEnrichmentQueue({
    ambientBudget: ENRICH_AMBIENT_BUDGET_CEIL,
  });

  flightState._drCorrection = new Cesium.Cartesian3(0, 0, 0);

  flightState._drCorrectionStartMs = 0;

  flightState._drPrevRaw = new Cesium.Cartesian3();

  flightState._drPrevDisplay = new Cesium.Cartesian3();

  flightState._drPrevMs = 0;

  flightState._drReconcileValid = false;

  /** @type {string|null} icao the reconciliation state currently belongs to */

  flightState._drReconcileIcao = null;

  /** @type {Cesium.Cartesian3} Scratch for the tracked model's rendered translation. */

  /** Scratch for the tracked model's world-space origin (the envelope centre). */

  flightState._scratchTrailClip = new Cesium.Cartesian3();

  /** Scratch for the shortened trail-head start. Owned by the head-segment
   *  callback alone, so nothing else can overwrite it mid-frame. */

  flightState._scratchTrailHead = new Cesium.Cartesian3();

  /** Hysteresis latch for the tracked contact's zoom regime, plus the selection it
   *  belongs to. Scoped per selection so a NEW target re-evaluates against the ENTER
   *  ceiling instead of inheriting the previous target's looser EXIT band. */

  /** @type {Cesium.Cartographic} Scratch for the grounded display-floor read. */

  flightState._scratchDisplayCarto = new Cesium.Cartographic();

  /** @type {Map<string, {cell: {lat: number, lon: number}, effectiveM: number|null,
   *  in: Cesium.Cartesian3, out: Cesium.Cartesian3|null, heldM: number|null,
   *  heldCell: {lat: number, lon: number}|null,
   *  heldTier: 'own'|'neighbor'|null, heldActive: boolean, seeded: boolean,
   *  probeMs: number|null, retiredMs: number|null,
   *  easedM: number|null, easeMs: number|null}>} Per-grounded-contact
   *  display-floor state: the cell it is currently reading (boundary hysteresis),
   *  the last input position and the effective floor that produced the cached
   *  output (rebuild skip), the last floor that actually RESOLVED for it plus the
   *  tier it came from (the hold, below), whether that floor is a REHYDRATED SEED
   *  rather than something measured while the contact stood here (`seeded` — it
   *  ranks below live evidence), and the value the downward ease is currently
   *  displaying while it approaches a lower floor.
   *  Dropped with the contact, and whenever it stops being a grounded billboard. */

  flightState._displayFloorState = new Map();

  /** @type {number} Poll counter handed to the corridor allocator: it rotates
   *  runs of EQUALLY needy contacts so a tie larger than the budget cycles across
   *  polls instead of the same prefix winning forever. */

  flightState._corridorEpoch = 0;

  /** @type {Cesium.Cartographic} Scratch for the corridor's display-end read. */

  flightState._scratchCorridorCarto = new Cesium.Cartographic();

  /** @type {Cesium.Cartesian3} Scratch for the corridor's dead-reckon probe. */

  flightState._scratchCorridorPos = new Cesium.Cartesian3();

  /** IR hot-target mode (owner playtest 2026-08-16): the NVG/FLIR post-styles
   *  map LUMINANCE, so mid-gray textured models read cold and vanish into
   *  terrain. While a boost style is active every model renders flat white
   *  (hottest); per-spec color/tint restores on style exit. Driven by ui.js
   *  setStyle via the `irBoost` layer param. */

  flightState._irBoost = false;

  /** Boosted models render UNLIT (owner cockpit-FLIR field rounds, 2026-08-16):
   *  the white tint alone is applied to the MATERIAL, so Cesium still
   *  sun-shades it — near-horizon viewing shows a plane's SIDE, ~90° to a high
   *  sun, so it rendered near-BLACK in FLIR/NVG while sun-lit neighbors glowed.
   *  LightingModel.UNLIT emits the flat white directly, orientation be damned.
   *  CRITICAL (field-verified via scene.pick): assigning customShader to an
   *  already-READY model is a silent no-op — the property sets but the shader
   *  program never rebuilds. The boost therefore flips by RELEASE-AND-RELOAD
   *  (see setParams), so every boosted model gets the shader AT CREATION.
   *  One shared shader instance — stateless, safe across models. */

  flightState._IR_UNLIT_SHADER = new Cesium.CustomShader({
    lightingModel: Cesium.LightingModel.UNLIT,
  });

  flightState._irReloadQueue = null;
  return flightState;
}

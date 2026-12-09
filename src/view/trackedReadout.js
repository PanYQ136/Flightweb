import {
  clearOverlaySource,
  setOverlayEntries,
  setOverlaySourceVisible,
} from '../overlays/worldOverlay.js';
import { WORLD_OVERLAY_STYLE } from '../overlays/worldOverlayTokens.js';

/**
 * @module trackedReadout
 * @description Presentation-model bridge for the protected tracked-target
 * entry in the shared world-overlay host. This module owns no canvas,
 * projection, frame listener, layout, fade, or paint path.
 */

const TRACKED_OVERLAY_SOURCE_ID = 'tracked';
const TRACKED_OVERLAY_SOURCE_OPTIONS = Object.freeze({
  cohortLimit: 1,
  collisionCapacity: 0,
  moving: true,
  solveIntervalMs: 0,
  hideInCockpit: true,
});
const TRACKED_BILLBOARD_SCALE = Object.freeze({
  near: 1000,
  nearValue: 3,
  far: 8_000_000,
  farValue: 0.5,
});

const DEFAULT_TRACKED_OVERLAY_HOST = Object.freeze({
  setEntries: setOverlayEntries,
  setVisible: setOverlaySourceVisible,
  clearSource: clearOverlaySource,
});

let _viewer = null;
let _trackedEntityChangedRemove = null;
let _selectedContext = null;
let _contextSelectedHandler = null;
let _contextClearedHandler = null;
let _aircraftSelectedHandler = null;
let _aircraftClearedHandler = null;
let _activeEntryId = null;
// The layer selection can outlive the follow camera: the map-controls view
// cycle detaches Cesium's EntityView (top-down / oblique) without clearing the
// selection. `viewer.trackedEntity` goes null in that case, so the card would
// vanish while the status bar and detail panel still name the aircraft. Hold the
// last published entity and fall back to it while it is still in the collection.
let _heldEntity = null;
const _overlayHost = DEFAULT_TRACKED_OVERLAY_HOST;

/**
 * Convert the former newline/inline label text into the explicit presentation
 * model used by the host.
 * @param {string} text Raw source-formatted label text.
 * @param {string} accent Source-owned accent color.
 * @param {{titleSegments?: Array<{text:string,dim?:boolean}>}} [options]
 *   Optional per-token title segments (F4 stale-speed dimming). The joined
 *   segment text must equal the first line so host measurement stays exact.
 * @returns {{title:string,details:string[],accent:string,titleSegments?:Array}}
 */
export function trackedLabelModelFromText(
  text,
  accent = WORLD_OVERLAY_STYLE.accent,
  options = {},
) {
  const raw = String(text || '').trim();
  if (!raw) return { title: '', details: [], accent };
  let lines;
  if (raw.includes('\n')) {
    lines = raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } else {
    const parts = raw.split(' · ');
    lines =
      parts.length > 1
        ? [parts[0].trim(), parts.slice(1).join(' · ').trim()]
        : [raw];
  }
  const model = { title: lines[0] || '', details: lines.slice(1), accent };
  const segments = Array.isArray(options.titleSegments)
    ? options.titleSegments.filter((s) => s && typeof s.text === 'string')
    : null;
  if (segments && segments.length) model.titleSegments = segments;
  return model;
}

/**
 * Read only the layer-owned display cache. There is deliberately no fallback
 * to `entity.position.getValue()`: doing so in the host's post-render phase
 * would recompute dead reckoning after the follow camera settled and jitter.
 * @param {Object|null} entity Tracked or selected presentation entity.
 * @returns {Object|null}
 */
function cachedTrackedDisplayPosition(entity) {
  if (!entity || typeof entity.gevDisplayPosition !== 'function') return null;
  try {
    return entity.gevDisplayPosition() || null;
  } catch {
    return null;
  }
}

/**
 * Anchor for the tracked CARD: the position the target is visually at.
 *
 * A layer that renders its tracked contact as a 3D model publishes
 * `gevVisualPosition`, which returns the translation that model is actually rendering
 * with. For a grounded aircraft that differs from the display position by the full
 * ground-snap offset (~100 m at an inland airport), so a card anchored to the display
 * position sits below the aircraft and climbs slowly as the coarse floor cell warms.
 *
 * Falls back to the display position, so layers without a 3D visual (and any layer
 * before its model is ready) are unchanged. This deliberately does NOT repurpose
 * `gevDisplayPosition`: that accessor carries the follow-camera anti-jitter contract
 * and must keep returning the value the camera settled on.
 * @param {Object|null} entity Tracked or selected presentation entity.
 * @returns {Object|null}
 */
function cachedTrackedVisualPosition(entity) {
  if (entity && typeof entity.gevVisualPosition === 'function') {
    try {
      const visual = entity.gevVisualPosition();
      if (visual) return visual;
    } catch {
      /* fall through to the display position */
    }
  }
  return cachedTrackedDisplayPosition(entity);
}

function entryIdFor(entity) {
  const explicit = String(entity?.gevTrackedId || '').trim();
  if (explicit) return explicit;
  const fallback = String(entity?.id || '').trim();
  return fallback ? `entity:${fallback}` : null;
}

function activeEntity() {
  return (
    _viewer?.trackedEntity || _selectedContext?.entity || heldEntity() || null
  );
}

/**
 * The camera-detached fallback: a layer entity this bridge still owns a card
 * for. Validated against the live collection every time so a removed entity can
 * never keep a stale card on screen.
 * @returns {Object|null}
 */
function heldEntity() {
  const held = _heldEntity;
  if (!held || !_viewer) return null;
  try {
    if (_viewer.entities?.contains?.(held) !== true) return null;
  } catch {
    return null;
  }
  return held;
}

/**
 * Does `entity` represent `id`? Host entry ids are `<layer>:<contact>`, so match
 * either the exact entry id or its trailing contact segment.
 * @param {Object|null} entity
 * @param {string} id
 * @returns {boolean}
 */
function entityMatchesId(entity, id) {
  const key = String(id || '').trim();
  if (!key) return false;
  const entryId = entryIdFor(entity) || '';
  return entryId === key || entryId.endsWith(`:${key}`);
}

/**
 * Build the host entry from a layer-owned tracked presentation model.
 * @param {Object|null} entity Tracked or selected presentation entity.
 * @returns {Object|null}
 */
function createTrackedOverlayEntry(entity) {
  const model = entity?.gevLabelModel;
  const id = entryIdFor(entity);
  if (!id || !model || typeof entity.gevDisplayPosition !== 'function') {
    return null;
  }
  const title = String(model.title || '').trim();
  if (!title) return null;
  return {
    id,
    position: () => cachedTrackedVisualPosition(entity),
    variant: 'tracked',
    tracked: true,
    protected: true,
    paintLane: 'tracked',
    collisionGroup: 'ambient-card',
    priority: Number.MAX_SAFE_INTEGER,
    title,
    details: Array.isArray(model.details)
      ? model.details.map((line) => String(line))
      : [],
    titleSegments: Array.isArray(model.titleSegments)
      ? model.titleSegments
      : undefined,
    accent: model.accent || WORLD_OVERLAY_STYLE.accent,
    cardStyle: model.cardStyle,
    selected: model.selected === true,
    leaderStyle: model.leaderStyle,
    leaderAnimationMs: model.leaderAnimationMs,
    leaderAnimationStartedAt: model.leaderAnimationStartedAt,
    leaderDrawRatio: model.leaderDrawRatio,
    anchorRadiusPx: Number.isFinite(Number(model.anchorRadiusPx))
      ? Math.max(0, Number(model.anchorRadiusPx))
      : 10,
    anchorRadiusScale: Object.prototype.hasOwnProperty.call(
      model,
      'anchorRadiusScale',
    )
      ? model.anchorRadiusScale
      : TRACKED_BILLBOARD_SCALE,
    minAnchorGapPx: 16,
    anchorGapPaddingPx: 10,
    verticalOnly: true,
    viewportMargin: 6,
    edgeFade: 'keyhole',
    horizonCull: true,
    terrainOcclusion: false,
    interactive: false,
  };
}

function publishEntity(entity) {
  const entry = createTrackedOverlayEntry(entity);
  if (!entry) {
    clearTrackedSource();
    return;
  }
  _activeEntryId = entry.id;
  _overlayHost.setEntries(
    TRACKED_OVERLAY_SOURCE_ID,
    [entry],
    TRACKED_OVERLAY_SOURCE_OPTIONS,
  );
  _overlayHost.setVisible(TRACKED_OVERLAY_SOURCE_ID, true);
}

function clearTrackedSource() {
  _activeEntryId = null;
  _overlayHost.clearSource(TRACKED_OVERLAY_SOURCE_ID);
}

function syncActiveEntity() {
  // Remember what the follow camera is holding: a later camera detach must not
  // lose the card, because the layer selection still owns this entity.
  if (_viewer?.trackedEntity) _heldEntity = _viewer.trackedEntity;
  publishEntity(activeEntity());
}

/**
 * Republish a layer's newly assigned `gevLabelModel` when that entity owns the
 * active tracked readout. Layers call this only when presentation text changes;
 * position remains the live frame-cache getter already registered with host.
 * @param {Object} entity Entity whose model changed.
 */
export function refreshTrackedReadout(entity) {
  if (!entity || !entryIdFor(entity)) return;
  const live = _viewer?.trackedEntity;
  // Another layer (or another contact) owns the readout: a label refresh must
  // not steal the card from it.
  if (live && live !== entity && entity !== _heldEntity) return;
  _heldEntity = entity;
  // Republish through the same resolution path as every other trigger, so a held
  // entity that has since left the collection clears its card instead of
  // freezing the last published frame.
  syncActiveEntity();
}

/** Current tracked host entry id, used to resolve its actual painted rectangle. */
export function getActiveTrackedReadoutId() {
  return _activeEntryId;
}

/** Static-context layers whose click selection publishes the readout card. */
const READOUT_CONTEXT_LAYERS = new Set(['alpr-cameras', 'local-adsb']);

/**
 * Initialize the model bridge and selection listeners. No render listener is
 * installed; the already-initialized world-overlay host owns the frame lane.
 * @param {Object} viewer Active Cesium viewer.
 */
export function initTrackedReadout(viewer) {
  if (!viewer || _viewer === viewer) return;
  if (_viewer) destroyTrackedReadout();
  _viewer = viewer;
  _overlayHost.setVisible(TRACKED_OVERLAY_SOURCE_ID, true);
  _trackedEntityChangedRemove =
    viewer.trackedEntityChanged?.addEventListener?.(() => {
      const live = viewer.trackedEntity;
      if (live) {
        _selectedContext = null;
        // A live follow camera is authoritative: adopt whatever it tracks.
        _heldEntity = live;
      }
      // `live === null` is a camera detach (top-down / oblique), not a
      // deselection: keep the held entity so its card stays with the aircraft.
      syncActiveEntity();
    }) || null;
  _contextSelectedHandler = (event) => {
    const record = event.detail;
    if (READOUT_CONTEXT_LAYERS.has(record?.layerId)) {
      _selectedContext = record;
      publishEntity(record.entity);
      return;
    }
    if (_selectedContext) {
      _selectedContext = null;
      syncActiveEntity();
    }
  };
  _contextClearedHandler = (event) => {
    if (
      !_selectedContext ||
      event.detail?.layerId === _selectedContext.layerId
    ) {
      _selectedContext = null;
      syncActiveEntity();
    }
  };
  _aircraftSelectedHandler = (event) => {
    _selectedContext = null;
    // A DIFFERENT contact was selected: the held readout belongs to the old one.
    const selectedId = String(event?.detail?.id || '').trim();
    if (
      selectedId &&
      _heldEntity &&
      !entityMatchesId(_heldEntity, selectedId)
    ) {
      _heldEntity = null;
    }
    syncActiveEntity();
  };
  _aircraftClearedHandler = (event) => {
    if (!_heldEntity || !entityMatchesId(_heldEntity, event?.detail?.id))
      return;
    _heldEntity = null;
    syncActiveEntity();
  };
  window.addEventListener('gev:entity-selected', _contextSelectedHandler);
  window.addEventListener(
    'gev:entity-selection-cleared',
    _contextClearedHandler,
  );
  window.addEventListener(
    'gev:awareness-subject-selected',
    _aircraftSelectedHandler,
  );
  window.addEventListener(
    'gev:awareness-subject-cleared',
    _aircraftClearedHandler,
  );
  syncActiveEntity();
  // Boot-verification contract: the track regression harness asserts this
  // exact line at init (dropped by the host migration; restored).
  console.log('[TrackedReadout] Initialized');
}

/** Tear down selection listeners and clear the host source. */
export function destroyTrackedReadout() {
  _trackedEntityChangedRemove?.();
  _trackedEntityChangedRemove = null;
  if (_contextSelectedHandler)
    window.removeEventListener('gev:entity-selected', _contextSelectedHandler);
  if (_contextClearedHandler)
    window.removeEventListener(
      'gev:entity-selection-cleared',
      _contextClearedHandler,
    );
  if (_aircraftSelectedHandler)
    window.removeEventListener(
      'gev:awareness-subject-selected',
      _aircraftSelectedHandler,
    );
  if (_aircraftClearedHandler)
    window.removeEventListener(
      'gev:awareness-subject-cleared',
      _aircraftClearedHandler,
    );
  _contextSelectedHandler = null;
  _contextClearedHandler = null;
  _aircraftSelectedHandler = null;
  _aircraftClearedHandler = null;
  _selectedContext = null;
  _heldEntity = null;
  clearTrackedSource();
  _overlayHost.setVisible(TRACKED_OVERLAY_SOURCE_ID, false);
  _viewer = null;
}

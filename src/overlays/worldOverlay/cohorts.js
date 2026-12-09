/**
 * @module worldOverlay/cohorts
 * @description Source registry, entry normalization, and bounded cohort
 * selection for the shared world-overlay host. Sources own data and business
 * rules; this module owns the presentation contract and the per-source
 * ambient surplus bound. Extracted mechanically from worldOverlay.js.
 */

import * as Cesium from 'cesium';
import { state } from './state.js';
import { invalidateHost } from './host.js';
import {
  BoundedCohort,
  stableIdentityHash,
} from '../../view/detectionCohort.js';
import { LabelArbiter } from '../../view/labelArbiter.js';
import { WORLD_OVERLAY_STYLE } from '../worldOverlayTokens.js';
import {
  DEFAULT_COHORT_LIMIT,
  MAX_SOURCE_COHORT_LIMIT,
  DEFAULT_COLLISION_CAPACITY,
  DEFAULT_MOVING_SOLVE_MS,
  VALID_VARIANTS,
  PAINT_LANE_INDEX,
  nowMs,
  clamp01,
  assertSourceId,
  entryKey,
  compareProtectedEntries,
  defaultCollisionGroup,
} from '../worldOverlayPrimitives.js';

/** Resolve an entry to one of the seven binding paint lanes. */
export function paintLaneForOverlayEntry(entry = {}) {
  if (PAINT_LANE_INDEX.has(entry.paintLane))
    return PAINT_LANE_INDEX.get(entry.paintLane);
  if (entry.tracked || entry.variant === 'tracked')
    return PAINT_LANE_INDEX.get('tracked');
  if (entry.selected || entry.variant === 'selected')
    return PAINT_LANE_INDEX.get('selected');
  if (entry.variant === 'thumbnail') return PAINT_LANE_INDEX.get('thumbnail');
  if (entry.variant === 'card') return PAINT_LANE_INDEX.get('ambient-card');
  if (entry.variant === 'track') return PAINT_LANE_INDEX.get('ambient-track');
  return PAINT_LANE_INDEX.get('ambient-label');
}

/**
 * Snapshot an entry's optional occlusion-test anchor into a host-owned
 * Cartesian3, mirroring the flights layer's `info.cullPosition || bb.position`
 * idiom: a source whose render anchor can land at or below the ellipsoid
 * (ground floor + lift in a negative-geoid region) supplies a LIFTED point
 * here so the horizon test judges the real surface instead of false-hiding it
 * near the limb. The render position stays datum-correct and untouched.
 *
 * Resolved exactly ONCE per setEntries and never re-read on the paint path:
 * - the property is read a single time, so an accessor-backed field is
 *   invoked once rather than once per validated component;
 * - a throwing accessor is contained here — it degrades that one entry to
 *   "no cull anchor" instead of aborting normalization for the whole source;
 * - the components are copied into a fresh Cartesian3, so a caller mutating
 *   or recycling its own vector after publishing cannot feed NaN (or a moved
 *   point) to the per-frame occluder.
 *
 * @param {object} entry - Raw source entry.
 * @returns {?Cesium.Cartesian3} Host-owned lifted anchor, or null.
 */
function snapshotCullPosition(entry) {
  let candidate;
  try {
    candidate = entry.cullPosition;
  } catch {
    return null; // a hostile/throwing accessor must not break the source
  }
  if (!candidate || typeof candidate !== 'object') return null;
  const { x, y, z } = candidate;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z))
    return null;
  return new Cesium.Cartesian3(x, y, z);
}

/**
 * Validate and copy a source entry into the shared presentation contract.
 * Source-specific objects remain opaque in `metadata`; they are never read by
 * the renderer.
 * @param {string} sourceId
 * @param {object} entry
 * @returns {object}
 */
export function normalizeOverlayEntry(sourceId, entry) {
  const source = assertSourceId(sourceId);
  if (!entry || typeof entry !== 'object')
    throw new TypeError('WorldOverlay entry must be an object');
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!id)
    throw new TypeError('WorldOverlay entry.id must be a non-empty string');
  const validPosition =
    typeof entry.position === 'function' ||
    (entry.position &&
      Number.isFinite(entry.position.x) &&
      Number.isFinite(entry.position.y) &&
      Number.isFinite(entry.position.z));
  if (!validPosition) {
    throw new TypeError(
      `WorldOverlay entry ${source}:${id} requires a Cartesian position or getter`,
    );
  }
  const variant = String(entry.variant || 'label');
  if (!VALID_VARIANTS.has(variant)) {
    throw new TypeError(`Unsupported WorldOverlay variant: ${variant}`);
  }
  const normalized = {
    id,
    source,
    position: entry.position,
    cullPosition: snapshotCullPosition(entry),
    variant,
    title: String(entry.title ?? ''),
    // P0-5：透传并过滤 titleSegments（老代码逐字段拷贝时漏掉它 → F4 置灰恒不可达）。
    titleSegments: Array.isArray(entry.titleSegments)
      ? entry.titleSegments
          .filter((s) => s && typeof s.text === 'string' && s.text.length > 0)
          .map((s) => ({ text: s.text, dim: s.dim === true }))
      : undefined,
    details: Array.isArray(entry.details)
      ? entry.details.map((line) => String(line))
      : [],
    accent: entry.accent || WORLD_OVERLAY_STYLE.accent,
    paintLane: entry.paintLane,
    priority: Number.isFinite(Number(entry.priority))
      ? Number(entry.priority)
      : 0,
    selected: entry.selected === true,
    pinned: entry.pinned === true,
    protected: entry.protected === true,
    tracked: entry.tracked === true || variant === 'tracked',
    active: entry.active === true,
    collisionGroup: String(
      entry.collisionGroup || defaultCollisionGroup(variant),
    ),
    // Explicit field pick rather than `{ ...entry, variant }`: the lane
    // resolver reads only these four, and a full spread re-invokes every
    // accessor the source put on its entry (a throwing one would abort
    // normalization for the whole batch).
    zIndex: Number.isFinite(Number(entry.zIndex))
      ? Number(entry.zIndex)
      : paintLaneForOverlayEntry({
          paintLane: entry.paintLane,
          tracked: entry.tracked,
          selected: entry.selected,
          variant,
        }) * 10,
    interactive: entry.interactive === true,
    accessibilityLabel: String(entry.accessibilityLabel || '').trim(),
    activate: typeof entry.activate === 'function' ? entry.activate : null,
    minDistance: Number.isFinite(Number(entry.minDistance))
      ? Math.max(0, Number(entry.minDistance))
      : 0,
    maxDistance: Number.isFinite(Number(entry.maxDistance))
      ? Math.max(0, Number(entry.maxDistance))
      : Number.POSITIVE_INFINITY,
    distanceFadeStartRatio: Number.isFinite(
      Number(entry.distanceFadeStartRatio),
    )
      ? Math.max(0, Math.min(1, Number(entry.distanceFadeStartRatio)))
      : 0.7,
    distanceScale: normalizeDistanceScale(entry.distanceScale),
    altitudeScale: normalizeAltitudeScale(entry.altitudeScale),
    minAltitude: Number.isFinite(Number(entry.minAltitude))
      ? Number(entry.minAltitude)
      : Number.NEGATIVE_INFINITY,
    altitudeFadeStart: Number.isFinite(Number(entry.altitudeFadeStart))
      ? Number(entry.altitudeFadeStart)
      : Number.POSITIVE_INFINITY,
    altitudeFadeEnd: Number.isFinite(Number(entry.altitudeFadeEnd))
      ? Number(entry.altitudeFadeEnd)
      : Number.POSITIVE_INFINITY,
    edgeFade:
      entry.edgeFade === false || entry.edgeFade === 'none'
        ? 'none'
        : 'keyhole',
    horizonCull: entry.horizonCull !== false,
    terrainOcclusion: entry.terrainOcclusion === true,
    sourceAlpha:
      typeof (entry.sourceAlpha ?? entry.alpha) === 'function'
        ? (entry.sourceAlpha ?? entry.alpha)
        : clamp01(entry.sourceAlpha ?? entry.alpha, 1),
    presentationScale:
      typeof entry.presentationScale === 'function'
        ? entry.presentationScale
        : Math.max(0, Number(entry.presentationScale) || 1),
    leaderProgress:
      typeof entry.leaderProgress === 'function'
        ? entry.leaderProgress
        : clamp01(entry.leaderProgress, 1),
    contentAlpha:
      typeof entry.contentAlpha === 'function'
        ? entry.contentAlpha
        : clamp01(entry.contentAlpha, 1),
    anchorDot: entry.anchorDot === true,
    leaderStyle: entry.leaderStyle === 'elbow' ? 'elbow' : 'straight',
    temporalAlpha: clamp01(entry.temporalAlpha, 1),
    gapPx: Number.isFinite(Number(entry.gapPx))
      ? Math.max(0, Number(entry.gapPx))
      : 12,
    leaderOffsetPx: Number.isFinite(Number(entry.leaderOffsetPx))
      ? Math.max(0, Number(entry.leaderOffsetPx))
      : 0,
    leaderAnimationMs: Number.isFinite(Number(entry.leaderAnimationMs))
      ? Math.max(0, Number(entry.leaderAnimationMs))
      : 0,
    leaderAnimationStartedAt: Number.isFinite(
      Number(entry.leaderAnimationStartedAt),
    )
      ? Number(entry.leaderAnimationStartedAt)
      : 0,
    leaderDrawRatio: Number.isFinite(Number(entry.leaderDrawRatio))
      ? Math.max(0.1, Math.min(0.9, Number(entry.leaderDrawRatio)))
      : 0.68,
    anchorRadiusPx: Number.isFinite(Number(entry.anchorRadiusPx))
      ? Math.max(0, Number(entry.anchorRadiusPx))
      : 0,
    anchorRadiusScale: normalizeDistanceScale(entry.anchorRadiusScale),
    minAnchorGapPx: Number.isFinite(Number(entry.minAnchorGapPx))
      ? Math.max(0, Number(entry.minAnchorGapPx))
      : 0,
    anchorGapPaddingPx: Number.isFinite(Number(entry.anchorGapPaddingPx))
      ? Math.max(0, Number(entry.anchorGapPaddingPx))
      : 0,
    verticalOnly: entry.verticalOnly === true,
    // Opt out of the arbiter's statefulness (min-lifetime pinning, re-entry
    // cooldown, enter/exit fades, sticky corner). Sources whose shipped
    // behaviour was a stateless per-frame rebuild set this to keep that feel.
    stateless: entry.stateless === true,
    // Opt-in ANCHOR separation, in CSS px at scale 1, scaled by paintScale at
    // projection. Rectangle overlap alone lets cards stack far denser than a
    // shipped anchor-separation pass did, because the leader gap does not shrink
    // with the card. 0 disables.
    minAnchorSeparationPx: Number.isFinite(Number(entry.minAnchorSeparationPx))
      ? Math.max(0, Number(entry.minAnchorSeparationPx))
      : 0,
    viewportMargin: Number.isFinite(Number(entry.viewportMargin))
      ? Math.max(0, Number(entry.viewportMargin))
      : 4,
    viewportPadding: Number.isFinite(Number(entry.viewportPadding))
      ? Math.max(0, Number(entry.viewportPadding))
      : 64,
    requireImage: entry.requireImage === true,
    safeTopRatio: Number.isFinite(Number(entry.safeTopRatio))
      ? Math.max(0, Number(entry.safeTopRatio))
      : 0,
    safeTopMaxPx: Number.isFinite(Number(entry.safeTopMaxPx))
      ? Math.max(0, Number(entry.safeTopMaxPx))
      : Number.POSITIVE_INFINITY,
    pinnedBypassesSafeTop: entry.pinnedBypassesSafeTop === true,
    placement: String(entry.placement || 'auto'),
    cardStyle: entry.cardStyle,
    image: entry.image ?? null,
    metadata: entry.metadata ?? null,
    thumbnailWidth: entry.thumbnailWidth,
    thumbnailHeight: entry.thumbnailHeight,
    thumbnailPadX: entry.thumbnailPadX,
    thumbnailPadTop: entry.thumbnailPadTop,
    thumbnailPadBottom: entry.thumbnailPadBottom,
    thumbnailTitleGap: entry.thumbnailTitleGap,
    thumbnailTitleHeight: entry.thumbnailTitleHeight,
    thumbnailTitleChars: entry.thumbnailTitleChars,
    thumbnailBackground: entry.thumbnailBackground,
    thumbnailTitleColor: entry.thumbnailTitleColor,
    thumbnailTitleFont: entry.thumbnailTitleFont,
    thumbnailLeaderColor: entry.thumbnailLeaderColor,
    thumbnailRuleColor: entry.thumbnailRuleColor,
    thumbnailRuleHeight: entry.thumbnailRuleHeight,
    thumbnailRadius: entry.thumbnailRadius,
    _overlayTacticalAccentColors: null,
    _overlayTrackDisplayTitle: null,
    _overlayTrackDisplayDetail: null,
    _overlayTrackDisplayText: '',
    _overlayThumbnailTitle:
      variant === 'thumbnail'
        ? String(entry.title ?? '')
            .toUpperCase()
            .slice(
              0,
              Math.max(0, Math.floor(Number(entry.thumbnailTitleChars) || 0)) ||
                undefined,
            )
        : '',
  };
  normalized._overlayKey = entryKey(source, id);
  normalized._cohortPriority = normalized.priority;
  normalized._cohortBand = 0;
  normalized._cohortHash = stableIdentityHash(source, id);
  normalized._cohortSourceId = id;
  normalized._overlayImageSlot =
    normalized.requireImage &&
    normalized.image &&
    Object.prototype.hasOwnProperty.call(normalized.image, 'frame')
      ? normalized.image
      : null;
  normalized._overlayLayout = {};
  return normalized;
}

function normalizeDistanceScale(curve) {
  if (!curve || typeof curve !== 'object') return null;
  const values = [curve.near, curve.nearValue, curve.far, curve.farValue].map(
    Number,
  );
  if (!values.every(Number.isFinite)) return null;
  const near = Math.max(0, values[0]);
  const nearValue = Math.max(0, values[1]);
  const far = Math.max(near, values[2]);
  const farValue = Math.max(0, values[3]);
  return { near, nearValue, far, farValue };
}

function normalizeAltitudeScale(curve) {
  if (!curve || typeof curve !== 'object') return null;
  const values = [
    curve.fullEnd,
    curve.midEnd,
    curve.end,
    curve.midValue,
    curve.endValue,
  ].map(Number);
  if (!values.every(Number.isFinite)) return null;
  const fullEnd = Math.max(0, values[0]);
  const midEnd = Math.max(fullEnd, values[1]);
  const end = Math.max(midEnd, values[2]);
  return {
    fullEnd,
    midEnd,
    end,
    midValue: Math.max(0, values[3]),
    endValue: Math.max(0, values[4]),
    smoothToMid: curve.smoothToMid === true,
  };
}

function normalizeSourceOptions(options = {}, previous = {}) {
  const requestedCapacity = Number(
    options.collisionCapacity ?? previous.collisionCapacity,
  );
  return {
    visible:
      options.visible !== undefined
        ? options.visible !== false
        : previous.visible !== false,
    hideInCockpit:
      options.hideInCockpit !== undefined
        ? options.hideInCockpit === true
        : previous.hideInCockpit === true,
    alpha: clamp01(options.alpha, previous.alpha ?? 1),
    cohortLimit: Math.max(
      1,
      Math.min(
        MAX_SOURCE_COHORT_LIMIT,
        Math.floor(
          Number(options.cohortLimit ?? previous.cohortLimit) ||
            DEFAULT_COHORT_LIMIT,
        ),
      ),
    ),
    collisionCapacity: Number.isFinite(requestedCapacity)
      ? Math.max(0, Math.floor(requestedCapacity))
      : DEFAULT_COLLISION_CAPACITY,
    maxVisible: Math.max(
      0,
      options.maxVisible ?? previous.maxVisible ?? Infinity,
    ),
    moving:
      options.moving !== undefined
        ? options.moving === true
        : previous.moving === true,
    solveIntervalMs: Math.max(
      0,
      Number(
        options.solveIntervalMs ??
          previous.solveIntervalMs ??
          DEFAULT_MOVING_SOLVE_MS,
      ) || 0,
    ),
  };
}

export function isProtected(entry) {
  return (
    entry.selected ||
    entry.pinned ||
    entry.protected ||
    entry.tracked ||
    paintLaneForOverlayEntry(entry) >= PAINT_LANE_INDEX.get('selected')
  );
}

/**
 * Bound one source/domain's ambient surplus without evicting protected items.
 * `LabelArbiter` performs the later cross-source, screen-space selection.
 * @param {Array<object>} entries
 * @param {number} limit
 * @param {Set<string>} [incumbentKeys]
 * @returns {Array<object>}
 */
export function selectBoundedOverlayCohort(
  entries,
  limit = DEFAULT_COHORT_LIMIT,
  incumbentKeys = new Set(),
) {
  const cap = Math.max(
    1,
    Math.min(
      MAX_SOURCE_COHORT_LIMIT,
      Math.floor(Number(limit) || DEFAULT_COHORT_LIMIT),
    ),
  );
  const protectedEntries = [];
  const bounded = new BoundedCohort(cap, MAX_SOURCE_COHORT_LIMIT);
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    if (isProtected(entry)) {
      protectedEntries.push(entry);
      continue;
    }
    bounded.consider(
      entry,
      incumbentKeys.has(entry._overlayKey) || incumbentKeys.has(entry.id),
    );
  }
  protectedEntries.sort(compareProtectedEntries);
  return protectedEntries.concat(bounded.values(cap));
}

export function sourceActive(source) {
  return (
    source.options.visible &&
    !(state._cockpitActive && source.options.hideInCockpit)
  );
}

export function getOrCreateDomain(domainId) {
  let domain = state._domains.get(domainId);
  if (!domain) {
    domain = {
      id: domainId,
      arbiter: new LabelArbiter(),
      candidates: [],
      candidateCount: 0,
      candidateMap: new Map(),
      protectedCandidates: [],
      protectedCount: 0,
      protectedRects: [],
      protectedRectCount: 0,
      // Pooled accepted-anchor ring for opt-in anchor separation. Parallel
      // arrays instead of objects so the pass allocates nothing per frame.
      sepX: [],
      sepY: [],
      sepR: [],
      sepSource: [],
      sepCount: 0,
      // C-5: per-source uniform grid over the accepted anchors above, so the
      // separation pass queries a bounded neighborhood instead of rescanning
      // every accepted anchor of the source.
      sepGrids: new Map(),
      renderEntries: [],
      demandBySource: new Map(),
      limitsBySource: new Map(),
      capacity: DEFAULT_COLLISION_CAPACITY,
      lastSolveAt: Number.NEGATIVE_INFINITY,
      moving: false,
      solveIntervalMs: DEFAULT_MOVING_SOLVE_MS,
    };
    state._domains.set(domainId, domain);
    state._domainList.push(domain);
  }
  return domain;
}

export function rebuildSourceCohorts(source) {
  const groups = new Map();
  source.demandByDomain.clear();
  for (const entry of source.entries.values()) {
    if (!groups.has(entry.collisionGroup)) groups.set(entry.collisionGroup, []);
    groups.get(entry.collisionGroup).push(entry);
    if (!isProtected(entry)) {
      source.demandByDomain.set(
        entry.collisionGroup,
        (source.demandByDomain.get(entry.collisionGroup) || 0) + 1,
      );
    }
  }
  let index = 0;
  for (const [domainId, entries] of groups) {
    const incumbentKeys = getOrCreateDomain(domainId).arbiter.selectedKeys;
    source.cohortDomainIds[index] = domainId;
    source.cohortLists[index] = selectBoundedOverlayCohort(
      entries,
      source.options.cohortLimit,
      incumbentKeys,
    );
    index++;
  }
  source.cohortCount = index;
  source.cohortDomainIds.length = index;
  source.cohortLists.length = index;
  source.cohortsDirty = false;
}

/**
 * C-6: rebuild only the sources whose entries actually changed since the last
 * frame. Publishes mark a per-source dirty flag instead of rebuilding eagerly,
 * so a burst of upserts coalesces into one rebuild and untouched sources never
 * rebuild. The incumbent key set read here is the previous solve's winners —
 * identical to what an eager publish-time rebuild saw, because solves only run
 * later in the same frame.
 */
export function rebuildDirtySourceCohorts() {
  for (let i = 0; i < state._sourceList.length; i++) {
    const source = state._sourceList[i];
    if (source.cohortsDirty) rebuildSourceCohorts(source);
  }
}

export function getOrCreateSource(sourceId, options = {}) {
  const id = assertSourceId(sourceId);
  let source = state._sources.get(id);
  if (!source) {
    source = {
      id,
      entries: new Map(),
      cohortDomainIds: [],
      cohortLists: [],
      cohortCount: 0,
      cohortsDirty: false,
      // C-15: entryId -> animation end timestamp for entries whose staged
      // leader reveal is still running. Maintained at publish time so the
      // per-frame activity probe sweeps only live animations, not every entry.
      leaderAnims: new Map(),
      demandByDomain: new Map(),
      options: normalizeSourceOptions(options),
    };
    state._sources.set(id, source);
    state._sourceList.push(source);
  } else if (options && Object.keys(options).length > 0) {
    source.options = normalizeSourceOptions(options, source.options);
  }
  return source;
}

/**
 * C-15: track one entry's staged leader reveal by its end timestamp. An entry
 * is animating exactly while `leaderAnimationMs > 0` and
 * `now - leaderAnimationStartedAt < leaderAnimationMs`, i.e. until
 * `startedAt + ms`. Registering at publish time and expiring at frame time
 * reproduces the old per-frame full-entry scan without walking inactive ones.
 */
function registerLeaderAnimation(source, entry) {
  if (entry.leaderAnimationMs > 0) {
    const endAt = entry.leaderAnimationStartedAt + entry.leaderAnimationMs;
    if (endAt > nowMs()) {
      source.leaderAnims.set(entry.id, endAt);
      return;
    }
  }
  source.leaderAnims.delete(entry.id);
}

/**
 * Replace all entries owned by a source atomically.
 * @param {string} sourceId
 * @param {object[]} entries
 * @param {object} [options]
 */
export function setOverlayEntries(sourceId, entries, options = {}) {
  if (state._destroyed) return;
  if (!Array.isArray(entries))
    throw new TypeError('WorldOverlay entries must be an array');
  const source = getOrCreateSource(sourceId, options);
  const normalized = entries.map((entry) =>
    normalizeOverlayEntry(source.id, entry),
  );
  const next = new Map();
  for (const entry of normalized) next.set(entry.id, entry);
  for (const entry of source.entries.values()) {
    if (!next.has(entry.id)) state._records.delete(entry._overlayKey);
    const replacement = next.get(entry.id);
    if (replacement && isProtected(entry) !== isProtected(replacement))
      getOrCreateDomain(entry.collisionGroup).arbiter.remove(entry._overlayKey);
  }
  source.entries = next;
  source.cohortsDirty = true;
  source.leaderAnims.clear();
  for (const entry of next.values()) registerLeaderAnimation(source, entry);
  updateEntryDiagnostics();
  invalidateHost();
}

/**
 * Insert or replace one entry without rebuilding another source.
 * @param {string} sourceId
 * @param {object} entry
 */
export function upsertOverlayEntry(sourceId, entry) {
  if (state._destroyed) return;
  const source = getOrCreateSource(sourceId);
  const normalized = normalizeOverlayEntry(source.id, entry);
  source.entries.set(normalized.id, normalized);
  source.cohortsDirty = true;
  registerLeaderAnimation(source, normalized);
  updateEntryDiagnostics();
  invalidateHost();
}

/**
 * Remove one entry by stable identity.
 * @param {string} sourceId
 * @param {string} entryId
 * @returns {boolean}
 */
export function removeOverlayEntry(sourceId, entryId) {
  if (state._destroyed) return false;
  const source = state._sources.get(assertSourceId(sourceId));
  if (!source) return false;
  const id = String(entryId);
  const removed = source.entries.delete(id);
  if (!removed) return false;
  state._records.delete(entryKey(source.id, id));
  source.leaderAnims.delete(id);
  source.cohortsDirty = true;
  updateEntryDiagnostics();
  invalidateHost();
  return true;
}

/**
 * Remove all entries while retaining the source's registration/options.
 * @param {string} sourceId
 * @returns {boolean}
 */
export function clearOverlaySource(sourceId) {
  if (state._destroyed) return false;
  const source = state._sources.get(assertSourceId(sourceId));
  if (!source) return false;
  for (const entry of source.entries.values())
    state._records.delete(entry._overlayKey);
  source.entries.clear();
  source.leaderAnims.clear();
  source.cohortDomainIds.length = 0;
  source.cohortLists.length = 0;
  source.cohortCount = 0;
  source.cohortsDirty = false;
  source.demandByDomain.clear();
  updateEntryDiagnostics();
  invalidateHost();
  return true;
}

/**
 * Enable/disable one registered source.
 * @param {string} sourceId
 * @param {boolean} visible
 */
export function setOverlaySourceVisible(sourceId, visible) {
  if (state._destroyed) return;
  const source = getOrCreateSource(sourceId);
  const next = visible !== false;
  if (source.options.visible === next) return;
  source.options.visible = next;
  invalidateHost();
}

export function updateEntryDiagnostics() {
  const entriesBySource = {};
  let entryCount = 0;
  for (const [sourceId, source] of state._sources) {
    entriesBySource[sourceId] = source.entries.size;
    entryCount += source.entries.size;
  }
  state._diagnostics.sourceCount = state._sources.size;
  state._diagnostics.entryCount = entryCount;
  state._diagnostics.entriesBySource = entriesBySource;
}

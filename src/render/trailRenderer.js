/**
 * @module trailRenderer
 * @description Shared track-history renderer (PRD WS-F F4; rebuilt round 6,
 * 2026-07-06; altitude gradient 2026-12-13).
 *
 * One trail = a POOL of short ENTITY polylines. Round 6 replaced the faded
 * per-vertex Primitive for two owner directives from the field:
 *  - "the line must ALWAYS be visible": the Primitive's depthFailAppearance
 *    did not reliably render segments below the photoreal mesh — entity
 *    polylines with `depthFailMaterial` DO (in-repo proof: CCTV's frustum
 *    wireframes read through geometry with exactly this), so occluded
 *    segments now draw dimmed instead of vanishing.
 *  - "show actual tracks, don't style them too much": the tail-fade is gone;
 *    the whole history renders at one readable alpha (dimmer where it passes
 *    behind/below geometry).
 *
 * 2026-12-13: altitude colouring. Cesium entity materials are per-polyline
 * constants (no vertex colour), and the bench showed the two shader routes
 * (ImageMaterial over `st.s`, vertex colours on a Primitive) both misbehave:
 * the texture sampled only the middle half of the band, and the Primitive
 * lost exact RGB. The bench-proven shape is therefore many SHORT segments,
 * each a constant colour from `trailColor.trailColorAt`, adjacent segments
 * differing by only a few degrees of hue so the body reads as a gradient.
 * Segment count grows with point count and is capped at 64.
 *
 * Trails update at poll cadence (~15-60 s) plus once on history backfill, so
 * replacing a body's positions is cheap. The segment entities are reused
 * across updates (no add/remove churn, no flicker).
 */
import * as Cesium from 'cesium';
import { registerPickOwner } from '../view/pickRegistry.js';
import { trailColorAt } from './trailColor.js';

// Round 6: trail ENTITIES are pickable (the old Primitive had
// allowPicking:false). A trail hugs its aircraft, so an unclaimed pick would
// read as "empty space" in every layer's click handler and deselect the very
// plane being tracked. Claiming the 'gev-trail:' id namespace makes
// isOwnedByOtherLayer() true for every layer — clicking a trail is a no-op
// everywhere. Registered once at module load; the predicate is pure.
registerPickOwner('trails', (pickedId) =>
  String(pickedId).startsWith('gev-trail:'),
);

/** @type {number} Uniquifier for trail entity ids (Cesium requires unique entity ids). */
let _trailSeq = 0;

/** @constant {number} Alpha where the trail passes the depth test. */
const TRAIL_ALPHA = 0.85;
/** @constant {number} Alpha where the trail is behind/below scene geometry —
 *  visible (owner: never vanish) but readable as occluded. */
const TRAIL_OCCLUDED_ALPHA = 0.4;
/** @constant {number} Squared distance (m^2) below which consecutive points are merged. */
const MIN_SEGMENT_DISTANCE_SQ = 0.01;
/** @constant {number} Hard cap on gradient segments per trail body. Each
 *  segment is one entity; 64 keeps the hue step below ~2 degrees on the
 *  cruise ramp while staying inside the polling budget. */
const MAX_TRAIL_SEGMENTS = 64;
/** @constant {number} Points per segment target — fewer points means wider
 *  hue steps, so segments are sized by point count, not by distance. */
const POINTS_PER_SEGMENT = 6;

/**
 * Create an always-visible polyline trail bound to a viewer.
 * @param {Cesium.Viewer} viewer - Viewer whose entity collection owns the trail.
 * @param {object} options - Trail options.
 * @param {string} options.color - CSS color string for the flat (non-graded) trail.
 * @param {number} [options.width=2.5] - Polyline width in pixels.
 * @param {boolean} [options.altitudeColor=true] - Grade the body by altitude.
 * @returns {{setPositions: function(Cesium.Cartesian3[], number[]=): void, setVisible: function(boolean): void, clear: function(): void, destroy: function(): void}}
 *   Trail handle: setPositions replaces the geometry, setVisible temporarily
 *   hides it without discarding history, clear empties it, and destroy removes
 *   the entities permanently.
 */
export function createTrail(
  viewer,
  { color, width = 2.5, altitudeColor = true },
) {
  const baseColor = Cesium.Color.fromCssColorString(color);
  /** @type {Cesium.Cartesian3[]} Current deduped positions (owned copy). */
  let current = [];
  /** @type {number[]} Heights aligned with `current` (empty = unknown). */
  let currentHeights = [];
  let destroyed = false;
  let visible = true;
  /** @type {Cesium.Entity|null} Flat-mode single entity (legacy path). */
  let entity = null;
  /** @type {Cesium.Entity[]} Gradient segment pool. */
  const pool = [];

  function ensureEntity() {
    if (entity || destroyed || !viewer || viewer.isDestroyed()) return;
    entity = viewer.entities.add({
      id: `gev-trail:${++_trailSeq}`,
      show: visible,
      polyline: {
        // Static positions: the body only changes when a delayed fix is
        // promoted (poll cadence), so let Cesium batch it instead of rebuilding
        // a 1k-point Primitive every frame via DynamicGeometryUpdater.
        positions: current,
        width,
        material: baseColor.withAlpha(TRAIL_ALPHA),
        // The owner-locked rule (round 6): a segment below the photoreal
        // mesh renders dimmed — it must never disappear into the ground.
        depthFailMaterial: baseColor.withAlpha(TRAIL_OCCLUDED_ALPHA),
        // trailPath already densifies near-field curves (20-150 m) and clamps
        // long/backfill legs to <= 2 km with ellipsoidal height correction.
        // Using NONE avoids per-frame GEODESIC subdivision + depthFail rebuild
        // spikes on dynamic CallbackProperty polylines while preventing globe tunneling.
        arcType: Cesium.ArcType.NONE,
      },
    });
  }

  function ensureSegment(index) {
    const existing = pool[index];
    if (existing) return existing;
    const created = viewer.entities.add({
      id: `gev-trail:${++_trailSeq}`,
      show: visible,
      polyline: {
        positions: [],
        width,
        material: baseColor.withAlpha(TRAIL_ALPHA),
        depthFailMaterial: baseColor.withAlpha(TRAIL_OCCLUDED_ALPHA),
        arcType: Cesium.ArcType.NONE,
      },
    });
    pool[index] = created;
    return created;
  }

  function hideSegmentsFrom(count) {
    for (let i = count; i < pool.length; i += 1) pool[i].show = false;
  }

  function hideFlat() {
    if (entity) entity.show = false;
  }

  /**
   * Split [0, n) into `segCount` overlapping ranges: range s is
   * [i0, i1] inclusive and i1 of one range equals i0 of the next, so the
   * rendered segment chain has no positional gap; only the constant colour
   * steps at the shared vertex.
   */
  function segmentRanges(n, segCount) {
    const ranges = [];
    for (let s = 0; s < segCount; s += 1) {
      const i0 = Math.round((s * (n - 1)) / segCount);
      const i1 = Math.round(((s + 1) * (n - 1)) / segCount);
      if (i1 > i0) ranges.push([i0, i1]);
    }
    return ranges;
  }

  return {
    /**
     * Replace the trail geometry with a chronological position list
     * (oldest first). Fewer than 2 distinct positions clears the trail.
     * @param {Cesium.Cartesian3[]} cartesians - Positions, oldest -> newest.
     * @param {number[]} [heights] - Optional per-point geodetic heights (m),
     *   index-aligned with `cartesians`. Enables the altitude gradient.
     */
    setPositions(cartesians, heights) {
      if (destroyed || !viewer || viewer.isDestroyed()) return;
      // Drop consecutive near-duplicates: zero-length segments add nothing.
      // Heights ride along so the gradient stays aligned with the point list.
      const source = Array.isArray(cartesians) ? cartesians : [];
      const heightSource =
        Array.isArray(heights) && heights.length === source.length
          ? heights
          : null;
      const positions = [];
      const keepHeights = [];
      for (let i = 0; i < source.length; i += 1) {
        const position = source[i];
        if (!position) continue;
        const last = positions[positions.length - 1];
        if (
          last &&
          Cesium.Cartesian3.distanceSquared(last, position) <
            MIN_SEGMENT_DISTANCE_SQ
        )
          continue;
        positions.push(position);
        if (heightSource) keepHeights.push(heightSource[i]);
      }
      current = positions.length >= 2 ? positions : [];
      currentHeights = current.length >= 2 ? keepHeights : [];

      const graded =
        altitudeColor &&
        currentHeights.length === current.length &&
        current.length >= 4;
      if (!graded) {
        // Legacy flat path (no heights supplied, or too few points to split).
        ensureEntity();
        hideSegmentsFrom(0);
        if (entity) {
          entity.show = visible;
          entity.polyline.positions = current;
          entity.polyline.material = baseColor.withAlpha(TRAIL_ALPHA);
          entity.polyline.depthFailMaterial =
            baseColor.withAlpha(TRAIL_OCCLUDED_ALPHA);
        }
        return;
      }

      hideFlat();
      const segCount = Math.max(
        2,
        Math.min(
          MAX_TRAIL_SEGMENTS,
          Math.round(current.length / POINTS_PER_SEGMENT),
        ),
      );
      const ranges = segmentRanges(current.length, segCount);
      for (let s = 0; s < ranges.length; s += 1) {
        const [i0, i1] = ranges[s];
        const middle = (i0 + i1) >> 1;
        const segmentColor = trailColorAt(currentHeights[middle], 1);
        const segment = ensureSegment(s);
        segment.show = visible;
        segment.polyline.positions = current.slice(i0, i1 + 1);
        segment.polyline.material = segmentColor.withAlpha(TRAIL_ALPHA);
        segment.polyline.depthFailMaterial =
          segmentColor.withAlpha(TRAIL_OCCLUDED_ALPHA);
      }
      hideSegmentsFrom(ranges.length);
    },

    /** Temporarily hide/show the trail without discarding accumulated history. */
    setVisible(nextVisible) {
      visible = nextVisible !== false;
      if (entity) entity.show = visible;
      for (const segment of pool) segment.show = visible;
    },

    /** Empty the trail without removing the entities (cheap re-arm). */
    clear() {
      current = [];
      currentHeights = [];
      if (entity) entity.polyline.positions = current;
      for (const segment of pool) {
        segment.polyline.positions = [];
        segment.show = false;
      }
    },

    /** Remove the trail entities permanently (layer disable/teardown). */
    destroy() {
      destroyed = true;
      current = [];
      currentHeights = [];
      const targets = entity ? [entity, ...pool] : [...pool];
      if (viewer && !viewer.isDestroyed()) {
        for (const target of targets) {
          try {
            viewer.entities.remove(target);
          } catch {
            /* torn down */
          }
        }
      }
      entity = null;
      pool.length = 0;
    },
  };
}

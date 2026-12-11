/**
 * Stateful label arbiter. Allocation quotas and the spatial candidate index
 * live in labelAllocationCore.js (P2-1); this module keeps the state machine.
 */
import {
  SpatialHash,
  SpatialCandidateQueue,
  cacheCandidateAnchorScalars,
  clampInt,
  EMPTY_CANDIDATES,
  FADE_IN_MS,
  FADE_OUT_MS,
  MIN_LIFETIME_MS,
  COOLDOWN_MS,
  pruneStampMap,
  resetLayerBucket,
  sortCandidateRange,
  firstOrderedPlacement,
  firstFreePlacement,
  renderPlacement,
  demandEntries,
  allocateLayerQuotasInto,
  normalizeAllocationStrategy,
} from './labelAllocationCore.js';

export {
  ALLOCATION_ELASTIC,
  ALLOCATION_WEIGHTED,
  ALLOCATION_STRATEGIES,
  normalizeAllocationStrategy,
  allocateLayerQuotas,
} from './labelAllocationCore.js';

/** Per-solve identity shared by every arbiter instance in this module. */
let _globalSolveStamp = 0;

function zeroCount(_value, key, map) {
  map.set(key, 0);
}

/** Stateful stable label selector shared by Sparse, Balanced, and Dense. */
export class LabelArbiter {
  constructor() {
    this.states = new Map();
    this.selectedKeys = new Set();
    this.solveRevision = 0;
    this.lastDiagnostics = null;
    this.lastActiveLayers = [];
    // Pooled solve working set. Everything here is candidate-scale and is
    // reused across solves so a moving cohort re-solves without churn.
    this._stateList = [];
    this._stateListDirty = true;
    this._candidates = [];
    this._layerBuckets = new Map();
    this._demand = new Map();
    this._quotas = new Map();
    this._acceptedByLayer = new Map();
    this._paintedByLayer = new Map();
    this._weightedQuotaScratch = [];
    this._quotaPriorityScratch = [];
    this._quotaRemainderScratch = [];
    this._activeLayersScratch = [];
    this._selectedCandidates = [];
    this._selectedPlacements = [];
    this._droppedKeys = [];
    this._attemptStamps = new Map();
    this._selectStamps = new Map();
    this._spatial = new SpatialHash();
    this._queue = new SpatialCandidateQueue();
  }

  /** Release an identity when its source changes between ambient and protected paint. */
  remove(key) {
    if (this.states.delete(key)) this._stateListDirty = true;
    this.selectedKeys.delete(key);
  }

  clear() {
    this.states.clear();
    this.selectedKeys.clear();
    this.solveRevision = 0;
    this.lastDiagnostics = null;
    this.lastActiveLayers = [];
    this._stateList.length = 0;
    this._stateListDirty = true;
    this._candidates.length = 0;
    this._layerBuckets.clear();
    this._quotas.clear();
    this._acceptedByLayer.clear();
    this._paintedByLayer.clear();
    this._selectedCandidates.length = 0;
    this._selectedPlacements.length = 0;
    this._droppedKeys.length = 0;
    this._attemptStamps.clear();
    this._selectStamps.clear();
    this._spatial.clear();
  }

  /** Refresh the pooled state list when solve membership has moved on. */
  _refreshStateList() {
    if (!this._stateListDirty) return this._stateList;
    const list = this._stateList;
    let index = 0;
    for (const state of this.states.values()) list[index++] = state;
    list.length = index;
    this._stateListDirty = false;
    return list;
  }

  /**
   * Number of live states, for indexed per-frame iteration. Callers must not
   * receive the pooled backing array — a caller that mutated it would desync
   * the arbiter permanently — and must not iterate `states` directly either,
   * because a Map iterator allocates a result object per step.
   * @returns {number}
   */
  activeStateCount() {
    return this._refreshStateList().length;
  }

  /**
   * Live state at `index`, valid for the current solve generation.
   * @param {number} index
   * @returns {object|undefined}
   */
  activeStateAt(index) {
    return this._refreshStateList()[index];
  }

  /**
   * Candidate preparation: filter the source into the pooled candidate list
   * and per-layer buckets, cache anchor scalars, and stable-sort each bucket
   * by the incumbency/priority order.
   * @returns {number} Accepted candidate count.
   */
  _prepareCandidates(source, now) {
    const candidateList = this._candidates;
    const list = Array.isArray(source) ? source : EMPTY_CANDIDATES;
    const byLayer = this._layerBuckets;
    byLayer.forEach(resetLayerBucket);
    let candidateCount = 0;
    for (let i = 0; i < list.length; i++) {
      const candidate = list[i];
      if (
        !candidate ||
        !candidate.key ||
        !candidate.layerId ||
        !(candidate.keyholeAlpha > 0)
      )
        continue;
      cacheCandidateAnchorScalars(candidate);
      candidateList[candidateCount++] = candidate;
      let bucket = byLayer.get(candidate.layerId);
      if (!bucket) {
        bucket = { list: [], count: 0 };
        byLayer.set(candidate.layerId, bucket);
      }
      bucket.list[bucket.count++] = candidate;
    }
    candidateList.length = candidateCount;
    byLayer.forEach((bucket) => {
      bucket.list.length = bucket.count;
      sortCandidateRange(bucket.list, bucket.count, this.states, now);
    });
    return candidateCount;
  }

  /**
   * Demand preparation: normalize the supplied demand, backfill omitted
   * candidate layers, apply per-layer limits, and collect the sorted active
   * layer list.
   * @returns {number} Total (limit-capped) demand.
   */
  _prepareDemand(options) {
    const demand = this._demand;
    demand.clear();
    if (options.demandByLayer instanceof Map) {
      options.demandByLayer.forEach((count, layerId) => {
        const normalized = Math.max(0, Math.floor(Number(count) || 0));
        if (normalized > 0) demand.set(String(layerId), normalized);
      });
    } else if (options.demandByLayer != null) {
      const supplied = demandEntries(options.demandByLayer);
      for (let i = 0; i < supplied.length; i++)
        demand.set(supplied[i][0], supplied[i][1]);
    }
    // A supplied demand map describes the full lightweight field while the
    // candidate list may be only a bounded materialized cohort. Keep defensive
    // support for candidate layers omitted by an incomplete caller map.
    this._layerBuckets.forEach((bucket, layerId) => {
      if (bucket.count > 0 && !demand.has(layerId))
        demand.set(layerId, bucket.count);
    });

    const limits = options.limitsByLayer;
    demand.forEach((count, layerId) => {
      demand.set(layerId, Math.min(count, limits?.get(layerId) ?? Infinity));
    });
    this._acceptedByLayer.forEach(zeroCount);
    const activeLayers = this._activeLayersScratch;
    let activeCount = 0;
    let totalDemand = 0;
    demand.forEach((count, layerId) => {
      totalDemand += count;
      activeLayers[activeCount++] = layerId;
    });
    activeLayers.length = activeCount;
    activeLayers.sort();
    return totalDemand;
  }

  /**
   * Constraint check + placement for one candidate: capacity/attempt/limit/
   * cooldown gates, then the first free (or fallback) placement, recorded into
   * the solve context on success.
   * @returns {boolean} Whether the candidate took a slot.
   */
  _attemptCandidate(ctx, candidate, allowOverlapFallback = false) {
    const {
      stamp,
      now,
      capacity,
      limits,
      attemptStamps,
      selectStamps,
      spatial,
      acceptedByLayer,
      selectedCandidates,
      selectedPlacements,
    } = ctx;
    if (
      ctx.selectedCount >= capacity ||
      attemptStamps.get(candidate.key) === stamp
    )
      return false;
    attemptStamps.set(candidate.key, stamp);
    const layerCount = acceptedByLayer.get(candidate.layerId) || 0;
    if (layerCount >= (limits?.get(candidate.layerId) ?? Infinity))
      return false;
    const previous = this.states.get(candidate.key);
    const stateless = candidate.stateless === true;
    // Stateless candidates ignore the re-entry cooldown (they return on the
    // very next solve, as their stateless originals did) and carry no sticky
    // corner, so above/below is re-decided from geometry every solve instead
    // of being pinned by whichever side happened to be free once.
    if (!stateless && !previous?.selected && previous?.cooldownUntil > now)
      return false;
    const sticky = stateless ? undefined : previous?.corner;
    let placement = firstFreePlacement(candidate, sticky, spatial);
    if (!placement && allowOverlapFallback)
      placement = firstOrderedPlacement(candidate, sticky);
    if (!placement) return false;
    spatial.add(placement.rect);
    selectStamps.set(candidate.key, stamp);
    selectedCandidates[ctx.selectedCount] = candidate;
    selectedPlacements[ctx.selectedCount] = placement;
    ctx.selectedCount++;
    acceptedByLayer.set(candidate.layerId, layerCount + 1);
    return true;
  }

  /** Per-layer quota spend: incumbents first, then the spatial queue. */
  _selectLayerCohorts(
    ctx,
    activeLayers,
    activeCount,
    quotas,
    preserveIncumbents,
  ) {
    const {
      queue,
      attemptStamps,
      stamp,
      spatial,
      selectedCandidates,
      selectedPlacements,
    } = ctx;
    for (let l = 0; l < activeCount; l++) {
      const layerId = activeLayers[l];
      const target = quotas.get(layerId) || 0;
      const bucket = this._layerBuckets.get(layerId);
      const layerList = bucket ? bucket.list : EMPTY_CANDIDATES;
      const layerCount = bucket ? bucket.count : 0;
      let accepted = 0;
      if (preserveIncumbents) {
        for (let i = 0; i < layerCount && accepted < target; i++) {
          const candidate = layerList[i];
          if (candidate.stateless || !this.states.get(candidate.key)?.selected)
            continue;
          if (this._attemptCandidate(ctx, candidate, true)) accepted++;
        }
      }
      if (accepted < target) {
        ctx.spatialQueueBuildCount++;
        queue.reset(
          layerList,
          layerCount,
          selectedCandidates,
          ctx.selectedCount,
          attemptStamps,
          stamp,
          spatial,
          this.states,
        );
        while (accepted < target) {
          ctx.spatialQueueNextCount++;
          const candidate = queue.next(attemptStamps, stamp);
          if (!candidate) break;
          if (this._attemptCandidate(ctx, candidate)) {
            accepted++;
            queue.addAnchor(
              candidate,
              selectedPlacements[ctx.selectedCount - 1],
            );
          }
        }
      }
    }
  }

  /** Spend any capacity left after the per-layer pass across all candidates. */
  _fillRemainingCapacity(ctx, candidateCount) {
    if (ctx.selectedCount >= ctx.capacity) return;
    const { queue, attemptStamps, stamp, spatial, selectedPlacements } = ctx;
    ctx.spatialQueueBuildCount++;
    queue.reset(
      this._candidates,
      candidateCount,
      ctx.selectedCandidates,
      ctx.selectedCount,
      attemptStamps,
      stamp,
      spatial,
      this.states,
    );
    while (ctx.selectedCount < ctx.capacity) {
      ctx.spatialQueueNextCount++;
      const candidate = queue.next(attemptStamps, stamp);
      if (!candidate) break;
      if (this._attemptCandidate(ctx, candidate)) {
        queue.addAnchor(candidate, selectedPlacements[ctx.selectedCount - 1]);
      }
    }
  }

  /**
   * Incumbent tallies for diagnostics. `selectedKeys` still holds the previous
   * solve's winners here, so both counts are read before it is updated.
   */
  _tallyIncumbents(ctx, candidateCount) {
    const candidateList = this._candidates;
    let eligibleIncumbents = 0;
    for (let i = 0; i < candidateCount; i++) {
      if (this.selectedKeys.has(candidateList[i].key)) eligibleIncumbents++;
    }
    let retainedIncumbents = 0;
    for (let i = 0; i < ctx.selectedCount; i++) {
      if (this.selectedKeys.has(ctx.selectedCandidates[i].key))
        retainedIncumbents++;
    }
    return { eligibleIncumbents, retainedIncumbents };
  }

  /** Start the exit fade for previously selected identities not re-selected. */
  _expireUnselected(ctx) {
    const { stamp, now, selectStamps } = ctx;
    const exitingStates = this._refreshStateList();
    for (let i = 0; i < exitingStates.length; i++) {
      const state = exitingStates[i];
      if (state.selected && selectStamps.get(state.key) !== stamp) {
        state.selected = false;
        state.exitStartedAt = now;
        // Stateless entries may be re-selected immediately; the cooldown exists
        // to damp thrash for sources that shipped with hysteresis.
        state.cooldownUntil = state.stateless
          ? 0
          : now + FADE_OUT_MS + COOLDOWN_MS;
      }
    }
  }

  /** Commit this solve's winners into the persistent state map. */
  _commitSelected(ctx, collectDiagnostics) {
    const { now, selectedCandidates, selectedPlacements, selectedCount } = ctx;
    const labelsByLayer = collectDiagnostics ? {} : null;
    for (let i = 0; i < selectedCount; i++) {
      const candidate = selectedCandidates[i];
      const placement = selectedPlacements[i];
      const key = candidate.key;
      const previous = this.states.get(key);
      const state = previous || {
        key,
        selected: false,
        selectedAt: now,
        enterStartedAt: now,
        exitStartedAt: null,
        cooldownUntil: 0,
        corner: undefined,
        stateless: false,
        lastCandidate: null,
        lastPlacement: null,
      };
      if (!state.selected) {
        state.selectedAt = now;
        state.enterStartedAt = now;
      }
      state.selected = true;
      state.exitStartedAt = null;
      state.cooldownUntil = 0;
      state.corner = placement.corner;
      state.stateless = candidate.stateless === true;
      state.lastCandidate = candidate;
      state.lastPlacement = placement;
      if (!previous) {
        this.states.set(key, state);
        this._stateListDirty = true;
      }
      if (labelsByLayer) {
        labelsByLayer[candidate.layerId] =
          (labelsByLayer[candidate.layerId] || 0) + 1;
      }
    }
    return labelsByLayer;
  }

  /** Refresh lastCandidate for every live identity, then prune long exits. */
  _refreshAndPruneStates(candidateCount, now) {
    const candidateList = this._candidates;
    for (let i = 0; i < candidateCount; i++) {
      const state = this.states.get(candidateList[i].key);
      if (state) state.lastCandidate = candidateList[i];
    }
    const livingStates = this._refreshStateList();
    for (let i = 0; i < livingStates.length; i++) {
      const state = livingStates[i];
      if (
        !state.selected &&
        now - (state.exitStartedAt || now) > FADE_OUT_MS + COOLDOWN_MS
      ) {
        this.states.delete(state.key);
        this._stateListDirty = true;
      }
    }
  }

  /** Roll selectedKeys forward to this solve's winners. */
  _updateSelectedKeys(ctx) {
    const { stamp, selectStamps, selectedCandidates, selectedCount } = ctx;
    const dropped = this._droppedKeys;
    let droppedCount = 0;
    this.selectedKeys.forEach((key) => {
      if (selectStamps.get(key) !== stamp) dropped[droppedCount++] = key;
    });
    for (let i = 0; i < droppedCount; i++) this.selectedKeys.delete(dropped[i]);
    dropped.length = droppedCount;
    for (let i = 0; i < selectedCount; i++)
      this.selectedKeys.add(selectedCandidates[i].key);
  }

  /**
   * Select a bounded, stable label cohort. The selection is byte-for-byte the
   * same as the original list-building implementation; only the working set is
   * pooled and the inner selection scan is a max-heap, so a moving cohort
   * re-solves without per-candidate allocation or O(n²) rescans.
   *
   * Duplicate keys: attempt and selection membership are tracked per KEY (the
   * stamp maps), exactly as the original `Set`/`Map` did, so two candidate
   * objects sharing one key still get a single attempt and a single slot. The
   * queue spread distances and few-placement masks live in candidate-indexed
   * pooled storage, so duplicates keep independent spatial state — harmless,
   * because only the one that wins the key is ever selected, but callers
   * should keep keys unique per solve.
   */
  solve(candidates, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const collectDiagnostics = options.collectDiagnostics !== false;
    const stamp = ++_globalSolveStamp;

    const candidateCount = this._prepareCandidates(candidates, now);
    const totalDemand = this._prepareDemand(options);
    const activeLayers = this._activeLayersScratch;
    const activeCount = activeLayers.length;

    const capacity = clampInt(options.capacity, 0, totalDemand);
    const strategy = normalizeAllocationStrategy(options.strategy);
    const quotas = allocateLayerQuotasInto(
      this._demand,
      capacity,
      strategy,
      options.layerWeights,
      activeLayers,
      activeCount,
      this._quotas,
      this._weightedQuotaScratch,
      this._quotaPriorityScratch,
      this._quotaRemainderScratch,
    );

    let sameActiveLayers = activeCount === this.lastActiveLayers.length;
    for (let i = 0; sameActiveLayers && i < activeCount; i++) {
      if (activeLayers[i] !== this.lastActiveLayers[i])
        sameActiveLayers = false;
    }
    const preserveIncumbents =
      options.preserveIncumbents !== false && sameActiveLayers;

    // One pooled-shape context per solve carries the mutable selection state
    // the private helpers share (selectedCount, diagnostic counters).
    const ctx = {
      stamp,
      now,
      capacity,
      limits: options.limitsByLayer,
      attemptStamps: this._attemptStamps,
      selectStamps: this._selectStamps,
      spatial: this._spatial,
      queue: this._queue,
      acceptedByLayer: this._acceptedByLayer,
      selectedCandidates: this._selectedCandidates,
      selectedPlacements: this._selectedPlacements,
      selectedCount: 0,
      spatialQueueBuildCount: 0,
      spatialQueueNextCount: 0,
    };
    ctx.spatial.reset();

    this._selectLayerCohorts(
      ctx,
      activeLayers,
      activeCount,
      quotas,
      preserveIncumbents,
    );
    this._fillRemainingCapacity(ctx, candidateCount);

    const { eligibleIncumbents, retainedIncumbents } = this._tallyIncumbents(
      ctx,
      candidateCount,
    );
    this._expireUnselected(ctx);
    const labelsByLayer = this._commitSelected(ctx, collectDiagnostics);
    this._refreshAndPruneStates(candidateCount, now);
    this._updateSelectedKeys(ctx);

    const previousActiveLayers = this.lastActiveLayers;
    this.lastActiveLayers = activeLayers;
    this._activeLayersScratch = previousActiveLayers;
    this.solveRevision++;
    this.lastDiagnostics = collectDiagnostics
      ? {
          strategy,
          capacity,
          selectedCount: ctx.selectedCount,
          quotas: Object.fromEntries(quotas),
          demand: Object.fromEntries(this._demand),
          labelsByLayer,
          solveRevision: this.solveRevision,
          spatialQueueBuildCount: ctx.spatialQueueBuildCount,
          spatialQueueNextCount: ctx.spatialQueueNextCount,
          eligibleIncumbents,
          retainedIncumbents,
        }
      : null;
    ctx.selectedCandidates.length = ctx.selectedCount;
    ctx.selectedPlacements.length = ctx.selectedCount;
    pruneStampMap(ctx.attemptStamps, candidateCount);
    pruneStampMap(ctx.selectStamps, candidateCount);
    return this.lastDiagnostics;
  }

  /**
   * Reproject accepted/fading identities from the current frame candidate map.
   * A caller-owned output array enables allocation-free per-frame rendering.
   */
  renderEntries(currentCandidates, now = Date.now(), out = [], limits = null) {
    const current =
      currentCandidates instanceof Map
        ? currentCandidates
        : new Map(
            (currentCandidates || []).map((candidate) => [
              candidate.key,
              candidate,
            ]),
          );
    const states = this._refreshStateList();
    let outIndex = 0;
    const painted = this._paintedByLayer;
    painted.forEach(zeroCount);
    // Reserve the live winners before spending any remaining slots on exit fades.
    if (limits)
      for (let i = 0; i < states.length; i++) {
        const state = states[i];
        if (!state.selected) continue;
        const candidate = current.get(state.key) || state.lastCandidate;
        if (candidate)
          painted.set(
            candidate.layerId,
            (painted.get(candidate.layerId) || 0) + 1,
          );
      }
    for (let i = 0; i < states.length; i++) {
      const state = states[i];
      let temporalAlpha;
      if (state.stateless) {
        // Hard cliffs, matching a per-frame rebuild: a stateless entry is either
        // fully painted this solve or gone. No enter ramp, no exit tail.
        temporalAlpha = state.selected ? 1 : 0;
      } else if (state.selected) {
        temporalAlpha = Math.min(
          1,
          Math.max(0, (now - state.enterStartedAt) / FADE_IN_MS),
        );
      } else {
        temporalAlpha =
          1 -
          Math.min(1, Math.max(0, (now - state.exitStartedAt) / FADE_OUT_MS));
      }
      if (temporalAlpha <= 0) continue;
      const candidate = current.get(state.key) || state.lastCandidate;
      if (!candidate) continue;
      if (limits && !state.selected) {
        const count = painted.get(candidate.layerId) || 0;
        if (count >= (limits.get(candidate.layerId) ?? Infinity)) continue;
        painted.set(candidate.layerId, count + 1);
      }
      const placement = renderPlacement(
        candidate,
        state.corner,
        state.lastPlacement,
      );
      if (!placement) continue;
      const entry = out[outIndex] || (out[outIndex] = {});
      entry.candidate = candidate;
      entry.placement = placement;
      entry.temporalAlpha = temporalAlpha;
      entry.selected = state.selected;
      outIndex++;
    }
    out.length = outIndex;
    return out;
  }

  /**
   * Return the bounded identities that still need per-frame placement data.
   * The grouped layer/source representation lets the render lane test live
   * membership without allocating composite keys for every losing source.
   */
  liveIdentities({ includeFading = true, now = Date.now() } = {}) {
    const grouped = new Map();
    for (const state of this.states.values()) {
      if (!state.selected) {
        if (!includeFading) continue;
        if (
          !Number.isFinite(state.exitStartedAt) ||
          now - state.exitStartedAt >= FADE_OUT_MS
        )
          continue;
      }
      const candidate = state.lastCandidate;
      if (!candidate?.layerId || candidate.sourceId == null) continue;
      if (!grouped.has(candidate.layerId))
        grouped.set(candidate.layerId, new Set());
      grouped.get(candidate.layerId).add(candidate.sourceId);
    }
    return grouped;
  }

  diagnostics() {
    return this.lastDiagnostics ? { ...this.lastDiagnostics } : null;
  }
}

export const LABEL_ARBITER_TIMING = Object.freeze({
  fadeInMs: FADE_IN_MS,
  fadeOutMs: FADE_OUT_MS,
  minimumLifetimeMs: MIN_LIFETIME_MS,
  cooldownMs: COOLDOWN_MS,
});

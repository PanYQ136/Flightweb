/**
 * Query methods — read/diagnostic surface. Part of queriesMethods split (R27);
 * shared deps come from createQueryMethods().
 */
import * as Cesium from 'cesium';
import { isPointerFree } from '../../state/inputOwnership.js';
import { modelVisualAnchor } from '../../render/modelVisualAnchor.js';
import { aircraftIncludedInNearby } from '../../view/aircraftNearbyPolicy.js';

export function createQueryReadMethods({
  flightState,
  parts,
  tr3bAircraftClass,
  formatFlightLevel,
  isMilitaryIcao,
  mapAnalystRecord,
  _contactLabel,
  _findCandidates,
}) {
  return {
    /**
     * Return a subsample of currently visible aircraft for detection overlay
     * rendering (e.g. bounding boxes drawn on-screen by the CCTV detection layer).
     *
     * Uses a deterministic stride + seed to select a spatially distributed
     * subset without sorting or shuffling.
     *
     * @param {object}  [options]
     * @param {number}  [options.maxCount] - Maximum number of objects to return.
     * @param {number}  [options.seed]     - Deterministic offset into the stride pattern.
     * @returns {Array<{position: Cesium.Cartesian3, id: string, type: string, skipLabel: boolean}>}
     */
    getDetectableObjects(options = {}) {
      if (
        !flightState.fleetView.billboardCollection ||
        !flightState.fleetView.billboardCollection.show
      )
        return [];
      // Compute a stride that evenly samples the billboard map.
      // seed shifts the starting offset so successive calls can sample
      // different aircraft without shuffling the underlying Map order.
      const maxCount = Number.isFinite(options.maxCount)
        ? Math.max(1, Math.floor(options.maxCount))
        : flightState.fleetView.billboards.size;
      const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : 0;
      const stride = Math.max(
        1,
        Math.ceil(flightState.fleetView.billboards.size / maxCount),
      );
      const start = seed % stride;

      const result = [];
      let idx = 0;
      for (const [icao24, bb] of flightState.fleetView.billboards) {
        const shouldTake = (idx - start) % stride === 0;
        idx++;
        if (!shouldTake) continue;
        if (
          flightState._cockpitContactMode &&
          icao24.toLowerCase() === flightState._cockpitSubjectId
        )
          continue;
        const isTracked = icao24 === flightState.tracking.icao;
        // Keep planes rendered as a 3D model (billboard hidden) so the detection box
        // doesn't vanish on the 2D→3D handoff; bb.position stays current while hidden.
        const model = flightState.fleetView.models.get(icao24) ?? null;
        const modelOwnsVisual = parts.rendering._modelOwnsVisual(icao24, model);
        if (!isTracked && !bb.show && !modelOwnsVisual) continue;
        const info = flightState.store.records.data.get(icao24);
        let object = flightState.fleetView.detectionObjects.get(icao24);
        if (!object) {
          object = {
            sourceId: icao24,
            type: 'AIR',
            _weldPos: new Cesium.Cartesian3(),
          };
          flightState.fleetView.detectionObjects.set(icao24, object);
        }
        // WELD: anchor to whatever actually owns the visual. A model-owned contact is
        // read straight off the translation the fleet tick already wrote into its
        // modelMatrix, so bracket and label sit on the aircraft you can see instead of
        // on the buried billboard position, which for a grounded plane is ~100 m below
        // and rises only as the coarse ground-floor cell warms. Zero extra sampling and
        // no `_modelDisplayPosition` call from postRender. Sprite-owned contacts keep
        // `bb.position` — sprite and bracket are co-located there, so association holds.
        const spec = modelOwnsVisual
          ? parts.rendering._modelSpec(info?.klass)
          : null;
        const pos = isTracked
          ? parts.motion._trackedVisualCached() || bb.position
          : modelOwnsVisual
            ? modelVisualAnchor(
                model.modelMatrix,
                spec.visualCenterNative,
                Number.isFinite(model.computedScale)
                  ? model.computedScale
                  : spec.scale,
                object._weldPos || (object._weldPos = new Cesium.Cartesian3()),
              )
            : bb.position;
        if (!pos) continue;
        object.position = pos;
        object.skipLabel = isTracked;
        // Card text only — declutter/cohort identity is `object.sourceId` (icao24).
        const callsign = info?.callsign;
        const registration = info?.registration;
        // Records and enrichment may change in place. Cache by field values,
        // while keeping the live visual anchor above independent of text.
        if (
          object.id === undefined ||
          object._labelCallsign !== callsign ||
          object._labelRegistration !== registration
        ) {
          object.id = _contactLabel(icao24, info);
          object._labelCallsign = callsign;
          object._labelRegistration = registration;
        }
        const altitude = info?.altitude;
        if (object._altitude !== altitude) {
          object._altitude = altitude;
          object.metric = formatFlightLevel(altitude); // altitude is metres
        }
        result.push(object);
        if (result.length >= maxCount) break;
      }
      if (
        flightState.fleetView.detectionObjects.size >
        flightState.fleetView.billboards.size + 512
      ) {
        for (const icao24 of flightState.fleetView.detectionObjects.keys()) {
          if (!flightState.fleetView.billboards.has(icao24))
            flightState.fleetView.detectionObjects.delete(icao24);
        }
      }
      return result;
    },

    /**
     * Rank every loaded aircraft against a free-text query, best first.
     *
     * R5：搜索候选列表。排名规则与 findByQuery 共用 contactMatch.js（严格分层：
     * hex 精确 > 呼号精确 > 注册号精确 > 前缀 > 子串），同层按 icao24 稳定排序，
     * 因此同一查询在两次轮询之间不会给出不同顺序。
     * @param {string} query - ICAO24 hex, callsign or registration (partial ok).
     * @param {{limit?: number}} [options] - Max results (1–20, default 8).
     * @returns {Array<object>} Descriptors in the findByQuery shape, best first.
     */
    findCandidates(query, { limit = 8 } = {}) {
      return _findCandidates(query, limit);
    },

    /**
     * Find a single aircraft by free-text query (the best match only).
     * Delegates to findCandidates so voice/analyst callers keep one ranking.
     * @param {string} query - ICAO24 hex or full/partial callsign.
     * @returns {{icao24: string, callsign: string|null, position: Cesium.Cartesian3, latitude: number, longitude: number, altitudeM: number, velocityMps: number|null, track: number|null}|null}
     *   Best match with a cloned, dead-reckoned position, or null if none.
     */
    findByQuery(query) {
      return _findCandidates(query, 1)[0] ?? null;
    },

    /**
     * R6：详情卡「重试」入口——重新排队这台飞机的机型/航段补全。
     * 只清该机的去重标记，不影响其他飞机已完成的补全。
     * @param {string} icao24
     */
    retryDetail(icao24) {
      parts.enrichment._retryDetail?.(String(icao24 || '').toLowerCase());
    },

    /**
     * Find aircraft near a given ECEF position, sorted ascending by distance.
     * Return shape: id / icao24 / position / distance.
     * @param {Cesium.Cartesian3} center - Reference position in ECEF coordinates.
     * @param {number} range - Maximum distance in meters (Infinity if not finite).
     * @param {number} [maxCount=50] - Maximum number of results to return.
     * @param {object} [options] Query membership options.
     * @param {boolean} [options.includeHidden=false] Include loaded horizon-hidden aircraft.
     * @returns {Array<{id: string, icao24: string, callsign: string|null, position: Cesium.Cartesian3, distance: number, aircraftClass: string|null, altitudeM: number|null, velocityMps: number|null, track: number|null}>}
     */
    getNearby(center, range, maxCount = 50, { includeHidden = false } = {}) {
      if (
        !center ||
        !flightState.fleetView.billboardCollection ||
        !flightState.fleetView.billboardCollection.show
      )
        return [];

      const limit = Number.isFinite(maxCount)
        ? Math.max(1, Math.floor(maxCount))
        : 50;
      const maxRange =
        Number.isFinite(range) && range > 0 ? range : Number.POSITIVE_INFINITY;

      const nearby = [];

      for (const [icao24, bb] of flightState.fleetView.billboards) {
        const isTracked = icao24 === flightState.tracking.icao;
        // Keep planes rendered as a 3D model (billboard hidden) so proximity counts
        // don't drop to zero on the 2D→3D handoff; bb.position stays current while hidden.
        if (
          !aircraftIncludedInNearby({
            isTracked,
            billboardShown: bb.show,
            modelRendering: parts.rendering._modelOwnsVisual(icao24),
            includeHidden,
          })
        )
          continue;

        const trackedPos = isTracked
          ? parts.motion._trackedDisplayCached()
          : null; // cached, no recompute (anti-jitter)
        const pos = trackedPos || bb.position;
        if (!pos) continue;

        const distance = Cesium.Cartesian3.distance(center, pos);
        if (distance > maxRange) continue;

        const info = flightState.store.records.data.get(icao24);
        const callsign = info?.callsign?.trim() || null;
        nearby.push({
          // Label. Callers that need identity read `icao24` (Context cohorts do).
          id: _contactLabel(icao24, info),
          icao24,
          callsign,
          position: pos,
          distance,
          // Filter surface: the cockpit next/previous path matches on THIS field
          // (militaryAwareness.aircraftClassMatchesFilter), so a converted contact
          // has to report the class it renders as or a `tr3b` filter skips it.
          aircraftClass: tr3bAircraftClass(
            icao24,
            String(info?.klass || '')
              .trim()
              .toLowerCase() || null,
          ),
          // R8: detail gate picks no-UV base-paint subject by type designator.
          typeCode: info?.typeCode ?? null,
          altitudeM: info?.altitude ?? null,
          velocityMps: info?.velocity ?? null,
          track: info?.true_track ?? null,
        });
      }

      nearby.sort((a, b) => a.distance - b.distance);
      return nearby.slice(0, limit);
    },

    /**
     * Whether this layer still carries a contact, in O(1).
     *
     * Presence consumers must not infer absence from `getAllPositions`: it stops
     * at its cap, and this layer routinely carries ~11k contacts against a
     * 1,000-row cap, so "not in the returned rows" is not "gone". Id matching
     * mirrors trackById: exact key first, then lowercase.
     * A disabled layer keeps its records but hides the collection, so it must
     * decline rather than answer from data the user can no longer see —
     * otherwise a preserved subject reads as fresh off stale hidden state.
     * @param {string} icao24 Contact identifier.
     * @returns {boolean|null} Presence, or null when the layer is disabled or
     *   holds no data and therefore cannot answer.
     */
    hasContact(icao24) {
      if (
        !flightState.fleetView.billboardCollection ||
        !flightState.fleetView.billboardCollection.show ||
        flightState.fleetView.billboards.size === 0
      )
        return null;
      if (!icao24) return false;
      const id = String(icao24).trim();
      return (
        flightState.fleetView.billboards.has(id) ||
        flightState.fleetView.billboards.has(id.toLowerCase())
      );
    },

    getAllPositions(maxCount = 500) {
      if (
        !flightState.fleetView.billboardCollection ||
        flightState.fleetView.billboards.size === 0
      )
        return [];
      const limit = Number.isFinite(maxCount)
        ? Math.max(1, Math.floor(maxCount))
        : 500;

      const result = [];
      for (const [icao24, bb] of flightState.fleetView.billboards) {
        const pos = bb.position;
        if (!pos) continue;
        const carto = Cesium.Cartographic.fromCartesian(
          pos,
          Cesium.Ellipsoid.WGS84,
          flightState._scratchCarto,
        );
        if (!carto) continue;
        const info = flightState.store.records.data.get(icao24);
        result.push({
          id: icao24, // identity (trackById resolves this)
          label: _contactLabel(icao24, info),
          position: pos,
          latitude: Cesium.Math.toDegrees(carto.latitude),
          longitude: Cesium.Math.toDegrees(carto.longitude),
          altitudeM: carto.height,
          airline: info?.airline ?? null,
          typeName: info?.typeName ?? null,
          typeCode: info?.typeCode ?? null,
          registration: info?.registration ?? null,
          origin:
            info?.route && parts.tracking._routeIsPlausible(icao24, info.route)
              ? info.route.origin.code
              : null,
          destination:
            info?.route && parts.tracking._routeIsPlausible(icao24, info.route)
              ? info.route.destination.code
              : null,
        });
        if (result.length >= limit) break;
      }
      return result;
    },

    /**
     * Snapshot the layer's in-memory records as plain JSON-safe objects for
     * the analyst query engine. On-demand only (called at most once per
     * spoken query) — zero per-frame cost, no listeners, no caching, no
     * enrichment fetches (cached adsbdb values only). Returns [] while the
     * layer is disabled or empty.
     * @param {number} [maxCount=2000] - Maximum records to return (truncation).
     * @returns {Array<Object>} See mapAnalystRecord for the record shape.
     */
    getAnalystRecords(maxCount = 2000) {
      if (
        !flightState.fleetView.billboardCollection ||
        !flightState.fleetView.billboardCollection.show ||
        flightState.store.records.data.size === 0
      )
        return [];
      const limit = Number.isFinite(maxCount)
        ? Math.max(1, Math.floor(maxCount))
        : 2000;
      const result = [];
      for (const [icao24, info] of flightState.store.records.data) {
        const routeOk =
          !!info?.route && parts.tracking._routeIsPlausible(icao24, info.route);
        result.push(
          mapAnalystRecord(icao24, info, {
            military: isMilitaryIcao(icao24),
            routeOk,
          }),
        );
        if (result.length >= limit) break;
      }
      return result;
    },

    /**
     * R10 验收权威口径：民航班队每个目标的 2D/3D 视觉归属（map 内的 billboard
     * 与 models map），不扫场景集合——军航层/历史孤儿 billboard 不属于班队视觉。
     */
    getFleetVisualState() {
      const out = [];
      for (const [icao24, bb] of flightState.fleetView.billboards) {
        const m = flightState.fleetView.models.get(icao24);
        out.push({
          icao24,
          bbShow: bb.show !== false,
          modelReady: m?.ready === true,
          modelShow: m?.show === true,
        });
      }
      return out;
    },

    /**
     * 验收/回归口径：当前可见 billboard 的屏幕坐标（CSS px），用于点击命中
     * 回归时定位真实图标的落点，避免用机位反推屏幕点造成空点误判。
     */
    getFleetBillboardScreens() {
      const viewer = flightState._viewer;
      if (!viewer) return [];
      const out = [];
      const now = viewer.clock.currentTime;
      for (const [icao24, bb] of flightState.fleetView.billboards) {
        if (bb.show === false) continue;
        const pos =
          typeof bb.position?.getValue === 'function'
            ? bb.position.getValue(now)
            : bb.position;
        if (!pos) continue;
        const screen = viewer.scene.cartesianToCanvasCoordinates(
          pos,
          new Cesium.Cartesian2(),
        );
        if (!screen) continue;
        out.push({
          icao24,
          x: Math.round(screen.x * 10) / 10,
          y: Math.round(screen.y * 10) / 10,
        });
      }
      return out;
    },

    /**
     * 点击选择诊断（`?verify=1`）：在给定 CSS 坐标做一次真实 pick，并回读
     * scrub 的吞点击窗口，区分“没打中 billboard”与“被航迹回溯吞掉”。
     */
    debugPickAt(x, y) {
      const viewer = flightState._viewer;
      if (!viewer) return null;
      const picked = viewer.scene.pick(new Cesium.Cartesian2(x, y));
      const scrub = flightState.tracking.scrub;
      const id = typeof picked?.id === 'string' ? picked.id : null;
      return {
        hasPick: Boolean(picked),
        id,
        primitiveId: picked?.primitive?.id ?? null,
        primitiveType: picked?.primitive?.constructor?.name ?? null,
        inBillboards:
          Boolean(id) &&
          (flightState.fleetView.billboards.has(id) ||
            flightState.fleetView.billboards.has(id.toLowerCase())),
        scrubActive: scrub?.active === true,
        pointerFree: isPointerFree(),
        suppressClickUntil: scrub?.state?.suppressClickUntil ?? 0,
        nowMs: performance.now(),
      };
    },

    /** R4 verification/UI surface: view-3D hysteresis state + camera altitude. */
    getView3dState() {
      return {
        active: flightState.fleetView.view3d === true,
        heightM:
          flightState._viewer?.camera?.positionCartographic?.height ?? null,
        models3dMode: flightState.fleetView.models3dMode,
        modelCount: flightState.fleetView.models.size,
        // R10：俯视第二触发状态与当前俯仰（验收迟滞/触发口径用）。
        topdown: flightState.fleetView.view3dTopdown === true,
        pitchDeg: flightState._viewer
          ? (flightState._viewer.camera.pitch * 180) / Math.PI
          : null,
      };
    },

    /**
     * R3 verification surface: the model spec a contact WOULD load (family,
     * exactness, livery decision) without instantiating it. Mirrors
     * modelInventory's spec authority so boundary assertions (no-UV families,
     * approximate neutral paint) can pick targets before tracking them.
     */
    getContactSpec(icao24) {
      const record = flightState.store.records.data.get(icao24);
      if (!record) return null;
      const spec = parts.rendering._modelSpec(record, icao24);
      return {
        icao24,
        callsign: record?.callsign?.trim() || null,
        modelKey: spec?.modelKey ?? null,
        typeCode: record.typeCode ?? null,
        typeName: record.typeName ?? null,
        aircraftClass: record.klass ?? null,
        family: spec?.family ?? null,
        exact: Boolean(spec?.exact),
        liveried: Boolean(spec?.livery),
        liveryGuess: Boolean(spec?.liveryGuess),
        selectedBase: Boolean(spec?.selectedBase),
        approximate: Boolean(spec?.approximate),
        noUv: Boolean(spec?.noUv),
        liveryUrl: spec?.livery ? spec.liveryTex || spec.url : null,
        liveryTex: spec?.liveryTex ?? null,
        specUrl: spec?.url ?? null,
        geometryKey: spec?.geometryKey ?? null,
        turnRateDps: Number.isFinite(record.turnRateDps)
          ? record.turnRateDps
          : null,
        pitchDeg: Number.isFinite(record.attitudePitchDeg)
          ? record.attitudePitchDeg
          : null,
        rollDeg: Number.isFinite(record.attitudeRollDeg)
          ? record.attitudeRollDeg
          : null,
      };
    },

    /**
     * Return layer health/status for the HUD stats chip.
     * @returns {{count: number, lastUpdate: number|null, stale: boolean, error: string|null, status: number|null, retryInSec: number}}
     */

    getStats() {
      return flightState.store.health();
    },
  };
}

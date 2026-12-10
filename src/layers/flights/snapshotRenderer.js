import * as Cesium from 'cesium';
import { cyberSonarBaseAlpha } from '../../cyberSonar.js';
import { displayLatLon } from '../../geo/coordFrame.js';
import {
  turnRateFromFixHistory,
  liftRepeatedGroundFix,
  synthesizeForwardKinematicsFix,
} from '../../data/motionModel.js';
import { aircraftIcon, fleetIconPx } from '../../render/aircraftIcons.js';
import {
  isRegionalCoverage,
  POLL_REMOVAL_CAP,
  POSITION_HISTORY_LIMIT,
} from './recordPolicy.js';

/** Apply reconciled aircraft records to Cesium resources and follow state. */
export function createFlightSnapshotRenderer({
  flightState,
  records,
  militaryRegistry,
  groundFloor,
  meshFloor,
  rendering,
  tracking,
  motion,
  enrichment,
  queries,
}) {
  const { refreshMilitaryRegistryIfStale } = militaryRegistry;
  const { warmGroundFloor } = groundFloor;
  const { sampleMeshFloorCells } = meshFloor;
  return function applySnapshot(snapshot, viewer) {
    const currentIcaos = new Set();
    const acceptedSnapshotIcaos = new Set();
    // Field-test round 3 (2026-07-06, Austin fleet-underground): viewer
    // subpoint + collected floor cells for the viewer-proximate low-contact
    // clamp below — one carto read per poll, one batch warm after the loop.
    const viewerCarto =
      (viewer || flightState._viewer)?.camera?.positionCartographic || null;
    const viewerLatDeg = viewerCarto
      ? Cesium.Math.toDegrees(viewerCarto.latitude)
      : null;
    const viewerLonDeg = viewerCarto
      ? Cesium.Math.toDegrees(viewerCarto.longitude)
      : null;
    const floorWarmPoints = [];

    // Classification and display policy consume source-independent observations.
    refreshMilitaryRegistryIfStale();
    for (const observation of snapshot.records) {
      const icao24 = observation.id;
      acceptedSnapshotIcaos.add(icao24);

      currentIcaos.add(icao24);
      const { prevMeta, meta, groundFlipped, fixEpochMs } = records.receive(
        observation,
        {
          viewerLatDeg,
          viewerLonDeg,
          trackedId: flightState.tracking.icao,
          floorWarmPoints,
        },
      );
      const [dispLat, dispLon] = displayLatLon(meta.rawLat, meta.rawLon);
      const position = Cesium.Cartesian3.fromDegrees(
        dispLon,
        dispLat,
        meta.renderAltitudeM,
      );
      // Either flip retires the previous one-shot ground sample.
      if (groundFlipped) flightState._groundSnap.forget(icao24);
      flightState.fleetView.cullPositions.set(
        icao24,
        meta.renderAltitudeM < 10
          ? Cesium.Cartesian3.fromDegrees(dispLon, dispLat, 12)
          : null,
      );
      const isTracked = icao24 === flightState.tracking.icao;

      // Append to position history stamped with the FEED's fix epoch
      // (time_position), not client receipt time — OpenSky positions arrive
      // 5-15s stale and receipt-time stamping is what caused the
      // back/forward oscillation. Only append when the fix actually
      // advances, so stale repeats don't create zero-dt segments.
      const fixTime = Cesium.JulianDate.fromDate(new Date(fixEpochMs));
      if (!flightState.fleetView.positionHistory.has(icao24)) {
        flightState.fleetView.positionHistory.set(icao24, []);
      }
      const history = flightState.fleetView.positionHistory.get(icao24);
      const newest = history[history.length - 1];
      if (!newest || Cesium.JulianDate.greaterThan(fixTime, newest.time)) {
        // Per-fix kinematics: the fix's own velocity/track ride along so the
        // extrapolation paths use the values that BELONG to the fix they
        // extend, not whatever the latest poll reported.
        history.push({
          time: fixTime,
          epochMs: fixEpochMs,
          position: position.clone(),
          velocity: meta.velocity,
          track: meta.true_track,
          verticalRate: meta.verticalRate,
        });
        if (history.length > POSITION_HISTORY_LIMIT) {
          history.shift();
        }
        // Turn rate from the fix-track history — computed once per new fix
        // (≤5 samples), consumed by the extrapolation paths at tick rate.
        meta.turnRateDps = turnRateFromFixHistory(history);
        // Trail accumulation is separate from the 5-fix DR history (PRD F1)
        // so the visible trail keeps growing while tracked. Ground traffic
        // appends nothing — a touchdown freezes the existing trail.
        // Round 2 (owner): ground traffic appends too — taxi history stays
        // live after touchdown (grounded flights positions are already
        // surface-clamped via the surfaceM chain, so the ground leg drapes).
        if (isTracked)
          tracking._appendTrailFix({
            position: position.clone(),
            timeSec: fixEpochMs / 1000,
            trackDeg: meta.true_track,
            speedMps: meta.velocity,
            verticalRateMps: meta.verticalRate,
          });
      } else {
        const modelOwnsGroundVisual = rendering._modelOwnsVisual(icao24);
        if (!modelOwnsGroundVisual) {
          liftRepeatedGroundFix(newest, position, meta.onGround);
        }
        // Apply fresh kinematics only from a forward synthetic fix. Mutating
        // the historical fix reprojects the entire stale interval and snaps
        // the rendered aircraft when course or speed changes late.
        const kinematicsChanged =
          newest.velocity !== meta.velocity || newest.track !== meta.true_track;
        if (kinematicsChanged) {
          const synthetic = synthesizeForwardKinematicsFix(newest, {
            epochMs: Date.now(),
            velocity: meta.velocity,
            track: meta.true_track,
            turnRateDps: meta.turnRateDps,
            verticalRate: meta.verticalRate,
          });
          if (synthetic) {
            history.push(synthetic);
            if (history.length > POSITION_HISTORY_LIMIT) history.shift();
            meta.turnRateDps = turnRateFromFixHistory(history);
            if (isTracked)
              tracking._appendTrailFix({
                position: synthetic.position.clone(),
                timeSec: synthetic.epochMs / 1000,
                trackDeg: synthetic.track,
                speedMps: synthetic.velocity,
                verticalRateMps: meta.verticalRate,
              });
          }
        }
      }

      if (flightState.fleetView.billboards.has(icao24)) {
        const bb = flightState.fleetView.billboards.get(icao24);
        // Reclassify if the category resolved/changed (first extended poll);
        // a ground flip (landing/takeoff) re-scales the SAME billboard in
        // place — the transition is a restyle, never a removal.
        // Round 5: depth policy is uniform (always depth-test-free, see
        // _groundDepthDistance) — nothing to flip on landing/takeoff.
        // Position AND rotation are owned by the fleet pass (_fleetTick);
        // course changes land on the next rotation pass (forced below).
        if (!isTracked) {
          // Refresh affiliation hue without clobbering the tick-owned
          // freshness × focus × horizon alpha composition.
          bb.color = rendering
            ._fleetBillboardColor(icao24)
            .withAlpha(cyberSonarBaseAlpha(bb));
        }
        if (
          prevMeta?.klass !== meta.klass ||
          groundFlipped ||
          flightState._cockpitContactMode
        ) {
          rendering._applyFleetBillboardPresentation(icao24, bb);
        }
        // Poll-path class change (category updates): same model resync rule
        // as the enrichment path — the class's GLB/scale may have changed.
        if (prevMeta?.klass !== meta.klass) rendering._syncModelToClass(icao24);
      } else {
        // Start where the fleet pass will draw it: the fleet renders behind
        // real time, so a fresh contact's displayed position is its fix
        // projected back to that delayed time, and a grounded contact is then
        // lifted onto the floor under that delayed position. Creating it at
        // the raw fix drew it ahead until the next fleet tick snapped it back;
        // skipping the floor started a taxiing contact low and then raised it.
        const delayed = motion._deadReckon(icao24, new Cesium.Cartesian3());
        const displayed =
          (delayed &&
            motion._floorGroundedDisplayPosition(
              icao24,
              flightState.store.records.data.get(icao24) || meta,
              delayed,
              rendering._modelOwnsVisual(icao24),
            )) ||
          position;
        const bb = flightState.fleetView.billboardCollection.add({
          position: displayed,
          image: aircraftIcon(rendering._iconKind(icao24, meta.klass)),
          // R7：统一固定屏幕像素；选中/追踪同尺寸，颜色区分。
          width: fleetIconPx(),
          height: fleetIconPx(),
          scale: 1,
          // Screen-projected rotation lands on the next fleet tick.
          rotation: 0,
          alignedAxis: Cesium.Cartesian3.ZERO,
          color: isTracked
            ? Cesium.Color.CYAN
            : rendering._fleetBillboardColor(icao24),
          sizeInMeters: false,
          scaleByDistance: undefined,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          // Grounded/near-surface planes sit at/below the photoreal tile
          // surface — render them depth-test-free so they never vanish up
          // close (_groundDepthDistance).
          disableDepthTestDistance: rendering._groundDepthDistance(),
          id: icao24,
          show: !isTracked, // hidden if currently tracked (entity replaces it)
        });
        flightState.fleetView.billboards.set(icao24, bb);
        rendering._applyFleetBillboardPresentation(icao24, bb);
      }

      // Takeoff while TRACKED: ground traffic drew no trail, so start one
      // from the fresh airborne history (touchdown needs no action — the
      // append gate above simply freezes the existing trail).
      if (isTracked && groundFlipped && !meta.onGround)
        tracking._startTrail(icao24);

      // If this is the tracked aircraft, update label text
      // (position updates automatically via dead-reckoning CallbackProperty)
      if (isTracked && flightState.tracking.entity) {
        tracking._updateTrackedLabelModel(icao24);
      }
    }

    // Remove aircraft only after MISSING_POLL_LIMIT consecutive absences.
    // OpenSky routinely drops aircraft for a single poll; immediate removal
    // made planes blink and yanked the camera off actively tracked flights.
    // EXCEPTION: likely-landed planes (last fix low + slow) get only
    // LANDED_MISSING_POLL_LIMIT — their disappearance means "landed", not a
    // feed gap, and the full grace left phantom planes parked at airports.
    // #1: a viewport bbox snapshot is geographically partial, so it cannot
    // certify absence outside the box — see records.absence({ regional }).
    const regionalCoverage = isRegionalCoverage(snapshot.coverage);
    // A：本轮已执行的删除数，用于把整批同时过期摊到若干轮。
    let removalsThisPoll = 0;
    for (const [icao24, bb] of flightState.fleetView.billboards) {
      if (currentIcaos.has(icao24)) continue;
      const absence = records.absence(icao24, {
        complete: snapshot.complete,
        retainIds: snapshot.retainIds,
        likelyLanded: queries._likelyLanded(icao24),
        regional: regionalCoverage,
      });
      if (absence === 'retain') {
        // #1：区域态下被跟踪目标若滑出盒子，它靠航位推算继续存在（records
        // .staleVisual 已置位），标签应同步显示 STALE，而不是把最后已知速度/
        // 高度当作实时值呈现。非跟踪目标由每帧 fleet tick 读到 isStaleVisual 变暗。
        if (
          regionalCoverage &&
          icao24 === flightState.tracking.icao &&
          flightState.tracking.entity
        ) {
          tracking._updateTrackedLabelModel(icao24);
        }
        continue;
      }
      if (absence === 'stale') {
        if (
          icao24 === flightState.tracking.icao &&
          flightState.tracking.entity
        ) {
          // Honest readout: the tracked plane has no faded billboard (its
          // entity owns the visual), so refresh the label — with icao24 now
          // in _missingPolls, _trackedLabelText appends the STALE cue so
          // last-known velocity/altitude aren't presented as live.
          tracking._updateTrackedLabelModel(icao24);
        }
        continue;
      }

      // A：本轮删除名额用完之后，非被跟踪目标顺延到下一轮。
      // absence() 在返回 'remove' 时已把该 id 的缺席计数清零，所以顺延的代价是
      // 下一轮重新走 stale→stale→remove，整体排空多花约 MISSING_POLL_LIMIT 轮
      // ——这正是要的"摊平"，不是丢数据。
      const isTrackedContact = icao24 === flightState.tracking.icao;
      if (!isTrackedContact && removalsThisPoll >= POLL_REMOVAL_CAP) continue;
      removalsThisPoll += 1;

      // If the tracked flight is truly gone, clear tracking BEFORE deleting
      // its state (M3 ordering, keep it): teardown reads the maps this loop
      // is about to delete (billboard restore, DR cache reset), and we must
      // never leave the camera mid-follow with stale tracking state. The
      // camera is then RELEASED IN PLACE — it stays where the follow left
      // it, fully free (owner decision 2026-07-02: no overview flyTo).
      // 被跟踪目标不受上面的上限约束：它真的消失时必须立刻放手。
      if (isTrackedContact) {
        tracking._clearTracking(false, { evicted: true });
      }

      flightState.fleetView.billboardCollection.remove(bb);
      flightState.fleetView.billboards.delete(icao24);
      rendering._releaseModel(icao24); // aged-out aircraft: drop its 3D model (no orphan / cap leak)
      records.forget(icao24);
      flightState.fleetView.cullPositions.delete(icao24);
      flightState.fleetView.positionHistory.delete(icao24);
      flightState.fleetView.displayCourse.delete(icao24);
      flightState._groundSnap.forget(icao24);
      flightState._displayFloorState.delete(icao24);
    }

    // Fresh courses arrived — force a rotation pass on the next fleet tick
    flightState._lastCamPoseSig = '';

    // Ambient type enrichment: give ON-SCREEN planes real types (bounded
    // sweep — see _sweepAmbientEnrichment; internally fail-silent).
    enrichment._sweepAmbientEnrichment();

    // 2026-08-19: the loop above only ever collects FIX cells, but a grounded
    // contact renders across every cell its dead-reckoned position drifts
    // through. Add those too, so the display clamp has data where the contact
    // actually is instead of silently passing.
    motion._collectDisplayCorridorCells(
      floorWarmPoints,
      viewerLatDeg,
      viewerLonDeg,
    );

    // Field-test round 3: one batch warm of the viewer-proximate low-contact
    // floor cells collected in the loop (fire-and-forget, single-flight;
    // read synchronously by NEXT poll's clamp).
    warmGroundFloor(floorWarmPoints);
    // Round 4: sample the RENDERED mesh for those same cells (one-shot per
    // cell, budget-capped, viewer-proximate, google-3d regime only). Own
    // billboards/models are excluded so a vertical probe can't land on an
    // aircraft instead of the pavement.
    sampleMeshFloorCells(flightState._viewer?.scene, floorWarmPoints, {
      excludeObjects: [
        ...flightState.fleetView.billboards.values(),
        ...flightState.fleetView.models.values(),
        flightState.tracking.model,
      ].filter(Boolean),
      viewerLat: viewerLatDeg,
      viewerLon: viewerLonDeg,
    });

    // Round 5: the grounded exact-key warm that used to live here is gone —
    // see the note where _warmGroundedAircraftSurfaceCache was removed. The
    // viewer-proximate coarse warm + mesh sampler above cover everything
    // whose height is actually visible.
    // Round 6: re-floor STALE grounded contacts. A parked plane whose
    // transponder went quiet stops receiving poll updates, so a floor that
    // warms AFTER its last fix never applied — it sat frozen at the geoid
    // (ATL verify: FFT4347 at −30.7 m, 305 m under the apron, forever).
    // Grounded contacts are static, so lifting the stored fix + billboard
    // in place is safe (the DR extrapolates a zero-velocity fix).
    motion._refloorStaleGroundedContacts(currentIcaos);

    return {
      count: flightState.fleetView.billboards.size,
      ids: acceptedSnapshotIcaos,
    };
  };
}

import * as picking from '../../view/pickRegistry.js';
import * as sprites from '../../render/spriteOrder.js';
import * as trails from '../../render/trailRenderer.js';
import * as aircraftPresentation from '../../domain/tr3bRegistry.js';
import * as camera from '../../view/trackedCamera.js';
import { formatFlightLevel } from '../../geo/renderAltitude.js';
import * as geoid from '../../geo/geoid.js';
import * as focus from '../../view/focusDeemphasis.js';
import * as readout from '../../view/trackedReadout.js';
import * as context from '../../state/contextStore.js';
import * as render from '../../renderGovernor.js';
import * as recession from '../../render/aircraftRecession.js';

/**
 * Build the single application-owned scene-service contract consumed by the
 * civil-flight layer. Each group exposes only the operations this layer
 * actually calls; hot paths still receive direct function references, so
 * narrowing does not add per-frame indirection.
 *
 * @param {{
 *   surface: { groundFloor: object, meshFloor: object, groundSnap: object },
 *   militaryRegistry: object,
 * }} input
 */
export function createCesiumSceneServices({ surface, militaryRegistry } = {}) {
  if (!surface) throw new TypeError('surface is required');
  const { groundFloor, meshFloor, groundSnap } = surface;
  const services = {
    presentation: {
      sprites: {
        registerSpriteCollection: sprites.registerSpriteCollection,
        unregisterSpriteCollection: sprites.unregisterSpriteCollection,
        restoreSpriteOrder: sprites.restoreSpriteOrder,
        restoreSpriteOrderOnEnable: sprites.restoreSpriteOrderOnEnable,
      },
      aircraftPresentation: {
        isTr3b: aircraftPresentation.isTr3b,
        tr3bIconKind: aircraftPresentation.tr3bIconKind,
        tr3bTypeLabel: aircraftPresentation.tr3bTypeLabel,
        tr3bAircraftClass: aircraftPresentation.tr3bAircraftClass,
        tr3bConvertedIds: aircraftPresentation.tr3bConvertedIds,
      },
      labels: {
        formatFlightLevel,
      },
      focus: {
        clearFocusTarget: focus.clearFocusTarget,
        nearFarScalarValueAtDistance: focus.nearFarScalarValueAtDistance,
        publishFocusTargetFromCachedPosition:
          focus.publishFocusTargetFromCachedPosition,
        setFocusDeemphasisParams: focus.setFocusDeemphasisParams,
        getFocusDeemphasisParams: focus.getFocusDeemphasisParams,
        setFocusEvidenceNowMs: focus.setFocusEvidenceNowMs,
        advanceFocusEvidenceNowMs: focus.advanceFocusEvidenceNowMs,
        focusNowMs: focus.focusNowMs,
        getFocusTarget: focus.getFocusTarget,
        advanceProjectedSpriteFocus: focus.advanceProjectedSpriteFocus,
      },
      readout: {
        trackedLabelModelFromText: readout.trackedLabelModelFromText,
        refreshTrackedReadout: readout.refreshTrackedReadout,
      },
      recession: {
        setAircraftRecessionParams: recession.setAircraftRecessionParams,
        getAircraftRecessionParams: recession.getAircraftRecessionParams,
        applyAircraftBillboardTreatment:
          recession.applyAircraftBillboardTreatment,
        applyAircraftModelTreatment: recession.applyAircraftModelTreatment,
      },
    },
    picking: {
      resolvePickId: picking.resolvePickId,
      registerPickOwner: picking.registerPickOwner,
      unregisterPickOwner: picking.unregisterPickOwner,
      isOwnedByOtherLayer: picking.isOwnedByOtherLayer,
      pickContact: picking.pickContact,
    },
    trail: {
      create: trails.createTrail,
    },
    camera: {
      applyTrackedCameraFrame: camera.applyTrackedCameraFrame,
    },
    terrain: {
      groundFloor: {
        cachedGroundFloor: groundFloor.cachedGroundFloor,
        GROUND_FLOOR_LIFT_M: groundFloor.GROUND_FLOOR_LIFT_M,
        neighborFloorM: groundFloor.neighborFloorM,
        stickyFloorCell: groundFloor.stickyFloorCell,
        displayFloorHeightM: groundFloor.displayFloorHeightM,
        coarseFloorCoord: groundFloor.coarseFloorCoord,
        corridorFloorCells: groundFloor.corridorFloorCells,
        allocateCorridorCells: groundFloor.allocateCorridorCells,
        resolveGroundFloorCellsBounded:
          groundFloor.resolveGroundFloorCellsBounded,
        floorAltitudeM: groundFloor.floorAltitudeM,
        warmGroundFloor: groundFloor.warmGroundFloor,
      },
      meshFloor: {
        sampleMeshFloorCells: meshFloor.sampleMeshFloorCells,
      },
      groundSnap: {
        createGroundSnap: groundSnap.createGroundSnap,
      },
      geoid: {
        ensureGeoidReady: geoid.ensureGeoidReady,
        geoidHeight: geoid.geoidHeight,
      },
    },
    context: {
      selectTrackedSubjectContext: context.selectTrackedSubjectContext,
      clearTrackedSubjectContext: context.clearTrackedSubjectContext,
      refreshTrackedSubjectContext: context.refreshTrackedSubjectContext,
    },
    render: {
      holdContinuousRender: render.holdContinuousRender,
      releaseContinuousRender: render.releaseContinuousRender,
    },
    military: {
      isMilitaryIcao: militaryRegistry.isMilitaryIcao,
      refreshMilitaryRegistryIfStale:
        militaryRegistry.refreshMilitaryRegistryIfStale,
    },
  };

  assertSceneServices(services);
  for (const [name, group] of Object.entries(services)) {
    if (name !== 'military') Object.freeze(group);
  }
  return Object.freeze(services);
}

const REQUIRED = Object.freeze({
  presentation: {
    sprites: {
      functions: [
        'registerSpriteCollection',
        'unregisterSpriteCollection',
        'restoreSpriteOrder',
        'restoreSpriteOrderOnEnable',
      ],
    },
    aircraftPresentation: {
      functions: [
        'isTr3b',
        'tr3bIconKind',
        'tr3bTypeLabel',
        'tr3bAircraftClass',
        'tr3bConvertedIds',
      ],
    },
    labels: { functions: ['formatFlightLevel'] },
    focus: {
      functions: [
        'clearFocusTarget',
        'nearFarScalarValueAtDistance',
        'publishFocusTargetFromCachedPosition',
        'setFocusDeemphasisParams',
        'getFocusDeemphasisParams',
        'setFocusEvidenceNowMs',
        'advanceFocusEvidenceNowMs',
        'focusNowMs',
        'getFocusTarget',
        'advanceProjectedSpriteFocus',
      ],
    },
    readout: {
      functions: ['trackedLabelModelFromText', 'refreshTrackedReadout'],
    },
    recession: {
      functions: [
        'setAircraftRecessionParams',
        'getAircraftRecessionParams',
        'applyAircraftBillboardTreatment',
        'applyAircraftModelTreatment',
      ],
    },
  },
  picking: [
    'resolvePickId',
    'registerPickOwner',
    'unregisterPickOwner',
    'isOwnedByOtherLayer',
    'pickContact',
  ],
  trail: ['create'],
  camera: ['applyTrackedCameraFrame'],
  terrain: {
    groundFloor: {
      functions: [
        'cachedGroundFloor',
        'neighborFloorM',
        'stickyFloorCell',
        'displayFloorHeightM',
        'coarseFloorCoord',
        'corridorFloorCells',
        'allocateCorridorCells',
        'resolveGroundFloorCellsBounded',
        'floorAltitudeM',
        'warmGroundFloor',
      ],
      constants: { GROUND_FLOOR_LIFT_M: 'number' },
    },
    meshFloor: { functions: ['sampleMeshFloorCells'] },
    groundSnap: { functions: ['createGroundSnap'] },
    geoid: { functions: ['ensureGeoidReady', 'geoidHeight'] },
  },
  context: [
    'selectTrackedSubjectContext',
    'clearTrackedSubjectContext',
    'refreshTrackedSubjectContext',
  ],
  render: ['holdContinuousRender', 'releaseContinuousRender'],
  military: ['isMilitaryIcao', 'refreshMilitaryRegistryIfStale'],
});

/** Fail at composition time, not on the first click or the first rendered frame. */
export function assertSceneServices(services) {
  assertNode(services, REQUIRED, 'SceneServices');
  return services;
}

function assertNode(value, spec, path) {
  if (Array.isArray(spec)) {
    if (!value || typeof value !== 'object')
      throw new TypeError(`${path} is required`);
    for (const key of spec) {
      if (typeof value[key] !== 'function')
        throw new TypeError(`${path}.${key} must be a function`);
    }
    return;
  }

  if (
    spec &&
    typeof spec === 'object' &&
    ('functions' in spec || 'constants' in spec)
  ) {
    if (!value || typeof value !== 'object')
      throw new TypeError(`${path} is required`);
    for (const key of spec.functions || []) {
      if (typeof value[key] !== 'function')
        throw new TypeError(`${path}.${key} must be a function`);
    }
    for (const [key, type] of Object.entries(spec.constants || {})) {
      if (typeof value[key] !== type)
        throw new TypeError(`${path}.${key} must be a ${type}`);
    }
    return;
  }

  if (!value || typeof value !== 'object')
    throw new TypeError(`${path} is required`);
  for (const [key, child] of Object.entries(spec))
    assertNode(value[key], child, `${path}.${key}`);
}

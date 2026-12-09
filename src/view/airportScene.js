/**
 * Airport ground-prop scene layer.
 *
 * Official Cesium path:
 *  - Entity + ModelGraphics for one draggable-free 3D prop per asset
 *    https://cesium.com/learn/cesiumjs/ref-doc/ModelGraphics.html
 *  - Camera.flyToBoundingSphere for the airport close-up, so the airport
 *    reference stays at the viewport centre instead of using Camera.flyTo's
 *    destination-as-position semantics
 *    https://cesium.com/learn/cesiumjs/ref-doc/Camera.html#flyToBoundingSphere
 *
 * The layer is strictly additive: it only adds entities when `show(airport)`
 * is called and removes them on `clear()`. Boot performs no network request.
 */
import * as Cesium from 'cesium';
import { buildAirportScenePlan } from '../domain/airportScenePlan.js';

const AIRPORT_CAMERA_HEIGHT_M = 220;
const AIRPORT_CAMERA_PITCH_DEG = -38;
// flyToBoundingSphere's range is the distance from the target, not altitude.
// Derive it so the camera lands at the intended 220 m altitude.
const AIRPORT_CAMERA_RANGE_M =
  AIRPORT_CAMERA_HEIGHT_M /
  Math.sin(Math.abs(Cesium.Math.toRadians(AIRPORT_CAMERA_PITCH_DEG)));

function resolveAsset(url) {
  return `${import.meta.env?.BASE_URL || '/'}${url.replace(/^\//, '')}`;
}

export function createAirportScene({ viewer, focus = true } = {}) {
  let entities = [];
  let currentCode = null;
  let currentPlan = [];

  const requestRender = () => {
    try {
      viewer?.scene?.requestRender?.();
    } catch {
      /* viewer may be tearing down */
    }
  };

  const clear = () => {
    const collection = viewer?.entities;
    for (const entity of entities) {
      try {
        collection?.remove?.(entity);
      } catch {
        /* entity already removed with a destroyed viewer */
      }
    }
    entities = [];
    currentCode = null;
    currentPlan = [];
    requestRender();
  };

  const focusAirport = (airport) => {
    if (!focus || !viewer?.camera?.flyToBoundingSphere) return;
    const elevFt = Number(airport.elevFt);
    const groundM = Number.isFinite(elevFt) ? elevFt * 0.3048 : 0;
    const target = Cesium.Cartesian3.fromDegrees(
      airport.lon,
      airport.lat,
      groundM,
    );
    viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 1), {
      offset: new Cesium.HeadingPitchRange(
        0,
        Cesium.Math.toRadians(AIRPORT_CAMERA_PITCH_DEG),
        AIRPORT_CAMERA_RANGE_M,
      ),
      duration: 0.9,
    });
  };

  const show = (airport = {}) => {
    clear();
    const plan = buildAirportScenePlan(airport);
    const collection = viewer?.entities;
    if (!plan.length || !collection?.add) {
      return { code: currentCode, rendered: 0, plan: [] };
    }

    currentCode = plan[0].code;
    currentPlan = plan;
    for (const item of plan) {
      const position = Cesium.Cartesian3.fromDegrees(
        item.lon,
        item.lat,
        item.elevM + item.liftM,
      );
      const hpr = new Cesium.HeadingPitchRoll(
        Cesium.Math.toRadians(item.headingDeg),
        0,
        0,
      );
      entities.push(
        collection.add({
          id: `airport-scene:${item.code}:${item.key}`,
          position,
          orientation: Cesium.Transforms.headingPitchRollQuaternion(
            position,
            hpr,
          ),
          model: {
            uri: resolveAsset(item.url),
            minimumPixelSize: 8,
            scale: 1,
            shadows: Cesium.ShadowMode.DISABLED,
          },
          label: {
            text: item.label,
            font: '12px "Microsoft YaHei", sans-serif',
            fillColor: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(0, -12),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
              200,
              Number.POSITIVE_INFINITY,
            ),
          },
        }),
      );
    }
    focusAirport(airport);
    requestRender();
    return { code: currentCode, rendered: entities.length, plan };
  };

  return {
    show,
    clear,
    stats: () => ({
      code: currentCode,
      rendered: entities.length,
      plan: currentPlan,
    }),
    dispose: clear,
  };
}

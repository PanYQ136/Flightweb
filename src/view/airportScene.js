/**
 * Airport ground-prop scene layer.
 *
 * Official Cesium path:
 *  - Entity + ModelGraphics for one draggable-free 3D prop per asset
 *    https://cesium.com/learn/cesiumjs/ref-doc/ModelGraphics.html
 *  - Camera.flyToBoundingSphere for the airport overview, so the airport
 *    reference stays at the viewport centre instead of using Camera.flyTo's
 *    destination-as-position semantics; the sphere is fitted to the ground
 *    pack's runway and pavement rings rather than a fixed close-up altitude.
 *    https://cesium.com/learn/cesiumjs/ref-doc/Camera.html#flyToBoundingSphere
 *
 * The layer is strictly additive: it only adds entities when `show(airport)`
 * is called and removes them on `clear()`. Boot performs no network request.
 */
import * as Cesium from 'cesium';
import {
  airportBoundsFromGround,
  airportCameraRange,
  airportFallbackBounds,
  AIRPORT_CAMERA_PITCH_DEG,
} from '../domain/airportCamera.js';
import { buildAirportScenePlan } from '../domain/airportScenePlan.js';
import { createAirportGroundLayer } from './airportGroundLayer.js';

const AIRPORT_CAMERA_SETTLE_MS = 900;

function resolveAsset(url) {
  return `${import.meta.env?.BASE_URL || '/'}${url.replace(/^\//, '')}`;
}

export function createAirportScene({ viewer, focus = true } = {}) {
  let entities = [];
  let currentCode = null;
  let currentPlan = [];
  let focusToken = 0;
  const settleTimers = new Set();
  const groundLayer = createAirportGroundLayer({ viewer });

  const requestRender = () => {
    try {
      viewer?.scene?.requestRender?.();
    } catch {
      /* viewer may be tearing down */
    }
  };

  const clear = () => {
    focusToken += 1;
    for (const timer of settleTimers) clearTimeout(timer);
    settleTimers.clear();
    groundLayer.clear();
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

  const focusAirport = (airport, bounds) => {
    if (!focus || !viewer?.camera?.flyToBoundingSphere) return;
    const targetBounds = bounds || airportFallbackBounds(airport);
    if (!targetBounds) return;
    const elevFt = Number(airport.elevFt);
    const groundM = Number.isFinite(elevFt) ? elevFt * 0.3048 : 0;
    const target = Cesium.Cartesian3.fromDegrees(
      targetBounds.lon,
      targetBounds.lat,
      groundM,
    );
    const fovY = Number(viewer.camera.frustum?.fovy);
    const fovDeg = Number.isFinite(fovY) ? Cesium.Math.toDegrees(fovY) : 60;
    viewer.camera.flyToBoundingSphere(
      new Cesium.BoundingSphere(target, targetBounds.radiusM),
      {
        offset: new Cesium.HeadingPitchRange(
          0,
          Cesium.Math.toRadians(AIRPORT_CAMERA_PITCH_DEG),
          airportCameraRange(targetBounds.radiusM, fovDeg),
        ),
        duration: 1.05,
      },
    );
  };

  /**
   * Prefer the real runway/pavement extent. Waiting is bounded so a slow or
   * failed ground pack cannot leave the camera still parked at the old view.
   */
  const focusWhenReady = (code, airport, groundPromise) => {
    let settled = false;
    const token = focusToken;
    const apply = (ground) => {
      if (settled || token !== focusToken || currentCode !== code) return;
      settled = true;
      focusAirport(
        airport,
        airportBoundsFromGround(ground) || airportFallbackBounds(airport),
      );
    };
    if (!groundPromise) {
      apply(null);
      return;
    }
    const timer = setTimeout(() => {
      settleTimers.delete(timer);
      apply(null);
    }, AIRPORT_CAMERA_SETTLE_MS);
    settleTimers.add(timer);
    Promise.resolve(groundPromise)
      .then((ground) => {
        clearTimeout(timer);
        settleTimers.delete(timer);
        apply(ground);
      })
      .catch(() => {
        clearTimeout(timer);
        settleTimers.delete(timer);
        apply(null);
      });
  };

  const show = (airport = {}) => {
    clear();
    currentCode =
      String(airport.code || '')
        .trim()
        .toUpperCase() || null;
    const plan = buildAirportScenePlan(airport);
    const collection = viewer?.entities;
    if (!plan.length || !collection?.add) {
      focusWhenReady(currentCode, airport, airport.groundPromise);
      void groundLayer.show(airport, airport.groundPromise);
      requestRender();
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
    focusWhenReady(currentCode, airport, airport.groundPromise);
    // Ground geometry is lazy and shares the detail-card's request promise,
    // so opening one airport does not hit the Gateway twice.
    void groundLayer.show(airport, airport.groundPromise);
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
      ground: groundLayer.stats(),
    }),
    dispose: clear,
  };
}

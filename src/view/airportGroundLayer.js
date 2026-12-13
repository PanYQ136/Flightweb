/**
 * X-Plane Gateway airport-ground overlay.
 *
 * The provider returns runway polygons, taxiway/apron polygons (with holes)
 * and runway end labels. This layer draws them as Cesium entities only while
 * an airport detail card is open; it is additive and removes every entity on
 * clear(). The geometry is already in [lon, lat] order from the server.
 *
 * Cesium API used:
 *  - PolygonGraphics / PolygonHierarchy:
 *    https://cesium.com/learn/cesiumjs/ref-doc/PolygonGraphics.html
 *  - Entity + LabelGraphics:
 *    https://cesium.com/learn/cesiumjs/ref-doc/Entity.html
 */

import * as Cesium from 'cesium';

const GROUND_FETCH_TIMEOUT_MS = 12_000;

function positionsFromRing(ring) {
  if (!Array.isArray(ring) || ring.length < 3) return null;
  const values = [];
  for (const point of ring) {
    const lon = Number(point?.[0]);
    const lat = Number(point?.[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    values.push(lon, lat);
  }
  return Cesium.Cartesian3.fromDegreesArray(values);
}

/**
 * Pure entity-description builder. Kept separate from viewer wiring so the
 * geometry contract can be tested without a WebGL context.
 */
export function buildGroundPlan(ground, elevM = 0) {
  const plan = [];
  if (!ground?.ok) return plan;
  const baseHeight = Number.isFinite(Number(elevM)) ? Number(elevM) : 0;

  for (const runway of Array.isArray(ground.runways) ? ground.runways : []) {
    const ring = positionsFromRing(runway?.polygon);
    if (!ring || ring.length < 3) continue;
    plan.push({
      kind: 'runway',
      id: `airport-ground:runway:${runway.ident || plan.length}`,
      hierarchy: new Cesium.PolygonHierarchy(ring),
      height: baseHeight + 0.8,
      color: Cesium.Color.fromCssColorString('#ffcf6a').withAlpha(0.34),
      outlineColor: Cesium.Color.fromCssColorString('#ffcf6a').withAlpha(0.85),
      label: null,
    });
    for (const end of Array.isArray(runway?.ends) ? runway.ends : []) {
      if (
        !end?.ident ||
        !Number.isFinite(Number(end.lat)) ||
        !Number.isFinite(Number(end.lon))
      ) {
        continue;
      }
      plan.push({
        kind: 'runway-label',
        id: `airport-ground:label:${runway.ident}:${end.ident}`,
        position: Cesium.Cartesian3.fromDegrees(
          end.lon,
          end.lat,
          baseHeight + 1.6,
        ),
        text: String(end.ident),
      });
    }
  }

  for (const pavement of Array.isArray(ground.pavements)
    ? ground.pavements
    : []) {
    const outer = positionsFromRing(pavement?.points);
    if (!outer || outer.length < 3) continue;
    const holes = (Array.isArray(pavement?.holes) ? pavement.holes : [])
      .map((hole) => positionsFromRing(hole))
      .filter(Boolean)
      .map((ring) => new Cesium.PolygonHierarchy(ring));
    plan.push({
      kind: 'pavement',
      id: `airport-ground:pavement:${plan.length}`,
      hierarchy: new Cesium.PolygonHierarchy(outer, holes),
      height: baseHeight + 0.35,
      color: Cesium.Color.fromCssColorString('#6f8797').withAlpha(0.2),
      outlineColor: null,
      label: null,
    });
  }

  return plan;
}

/**
 * @param {{
 *  viewer: import('cesium').Viewer,
 *  fetchImpl?: typeof fetch,
 * }} options
 */
export function createAirportGroundLayer({
  viewer,
  fetchImpl = globalThis.fetch,
} = {}) {
  let entities = [];
  let currentCode = null;
  let requestToken = 0;
  let controller = null;
  let lastResult = null;

  const requestRender = () => {
    try {
      viewer?.scene?.requestRender?.();
    } catch {
      /* viewer may be tearing down */
    }
  };

  const clear = () => {
    requestToken += 1;
    controller?.abort?.();
    controller = null;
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
    lastResult = null;
    requestRender();
  };

  const addPlan = (plan) => {
    const collection = viewer?.entities;
    if (!collection?.add) return 0;
    let rendered = 0;
    for (const item of plan) {
      if (item.kind === 'runway') {
        entities.push(
          collection.add({
            id: item.id,
            polygon: {
              hierarchy: item.hierarchy,
              height: item.height,
              material: item.color,
              outline: true,
              outlineColor: item.outlineColor,
              outlineWidth: 1,
              arcType: Cesium.ArcType.GEODESIC,
            },
          }),
        );
        rendered += 1;
      } else if (item.kind === 'pavement') {
        entities.push(
          collection.add({
            id: item.id,
            polygon: {
              hierarchy: item.hierarchy,
              height: item.height,
              material: item.color,
              outline: false,
              arcType: Cesium.ArcType.GEODESIC,
            },
          }),
        );
        rendered += 1;
      } else if (item.kind === 'runway-label') {
        entities.push(
          collection.add({
            id: item.id,
            position: item.position,
            label: {
              text: item.text,
              font: '12px "Microsoft YaHei", sans-serif',
              fillColor: Cesium.Color.WHITE,
              outlineColor: Cesium.Color.BLACK,
              outlineWidth: 2,
              style: Cesium.LabelStyle.FILL_AND_OUTLINE,
              verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
              pixelOffset: new Cesium.Cartesian2(0, -6),
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
              distanceDisplayCondition: new Cesium.DistanceDisplayCondition(
                0,
                6_000,
              ),
            },
          }),
        );
        rendered += 1;
      }
    }
    requestRender();
    return rendered;
  };

  const loadFromNetwork = async (code) => {
    const timeout = AbortSignal.timeout(GROUND_FETCH_TIMEOUT_MS);
    const signal = controller
      ? AbortSignal.any([controller.signal, timeout])
      : timeout;
    const res = await fetchImpl(
      `/api/airport/ground?icao=${encodeURIComponent(code)}`,
      { signal },
    );
    if (!res.ok) return null;
    const payload = await res.json();
    return payload?.ok === true ? payload : null;
  };

  async function show(airport = {}, groundPromise = null) {
    const code = String(airport?.code || '')
      .trim()
      .toUpperCase();
    clear();
    if (!code) return { code: null, rendered: 0 };
    currentCode = code;
    const token = requestToken;
    controller = new AbortController();
    const elevM = Number.isFinite(Number(airport?.elevFt))
      ? Number(airport.elevFt) * 0.3048
      : 0;

    let ground = null;
    try {
      ground = groundPromise
        ? await groundPromise
        : await loadFromNetwork(code);
    } catch {
      ground = null;
    }
    if (token !== requestToken || currentCode !== code) {
      return { code, rendered: 0 };
    }
    if (!ground?.ok) {
      lastResult = { code, rendered: 0, unavailable: true };
      return lastResult;
    }
    const plan = buildGroundPlan(ground, elevM);
    const rendered = addPlan(plan);
    lastResult = {
      code,
      rendered,
      runways: ground.counts?.runways ?? ground.runways?.length ?? 0,
      pavements: ground.counts?.pavements ?? ground.pavements?.length ?? 0,
      source: ground.source || 'xplane-gateway',
      truncated: ground.truncated === true,
    };
    return lastResult;
  }

  return {
    show,
    clear,
    stats: () => ({
      ...lastResult,
      code: currentCode,
      entities: entities.length,
    }),
    dispose: clear,
  };
}

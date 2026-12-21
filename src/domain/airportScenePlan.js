// @ts-check
/**
 * Airport ground-prop layout for the scene layer.
 *
 * Pure data only: no Cesium import, so the placement math can be tested in
 * Node. The renderer converts these metre offsets to WGS84 positions.
 *
 * Asset dimensions are the measured glTF bounds in `scene/catalog.json`; the
 * model origin is the bounding-box centre, so each prop is lifted by half its
 * local height to keep it on the apron instead of half-buried.
 */

export const AIRPORT_SCENE_ASSETS = Object.freeze({
  airport_truck: Object.freeze({
    url: '/models/scene/airport_truck.glb',
    dimsM: Object.freeze([2.2737, 1.9873, 3.3408]),
    label: 'Airport service truck', // i18n-ignore
    author: 'BlueMesh',
    license: 'CC BY-NC 4.0',
    source: 'https://skfb.ly/6RLxD',
  }),
  fire_truck: Object.freeze({
    url: '/models/scene/fire_truck.glb',
    dimsM: Object.freeze([2.5711, 2.1621, 7.7226]),
    label: 'Airport fire truck', // i18n-ignore
    author: 'codexito',
    license: 'CC BY 4.0',
    source: 'https://skfb.ly/KzqZ',
  }),
  antenna: Object.freeze({
    url: '/models/scene/antenna.glb',
    dimsM: Object.freeze([0.4359, 4.1997, 0.4297]),
    label: 'Airport antenna', // i18n-ignore
    author: 'Apokalips123',
    license: 'CC BY 4.0',
    source: 'https://skfb.ly/6UqO7',
  }),
});

const METERS_PER_DEG_LAT = 111_320;

/** The three props form a small east-apron cluster clear of the detail panel. */
const LAYOUT = Object.freeze([
  Object.freeze({
    asset: 'airport_truck',
    eastM: 90,
    northM: 60,
    headingDeg: 90,
  }),
  Object.freeze({
    asset: 'fire_truck',
    eastM: 160,
    northM: 110,
    headingDeg: 270,
  }),
  Object.freeze({
    asset: 'antenna',
    eastM: 40,
    northM: -30,
    headingDeg: 0,
  }),
]);

function degreesOffset(eastM, latDeg) {
  const cosLat = Math.max(0.01, Math.cos((latDeg * Math.PI) / 180));
  return eastM / (METERS_PER_DEG_LAT * cosLat);
}

/**
 * Build the renderer-independent airport prop plan.
 *
 * @param {{code?:string, icao?:string, lat?:number, lon?:number, elevFt?:number, type?:string}} [airport]
 * @returns {Array<{key:string, code:string, url:string, lat:number, lon:number,
 *   elevM:number, liftM:number, headingDeg:number, eastM:number, northM:number,
 *   dimsM:readonly number[], label:string, author:string, license:string, source:string}>}
 */
export function buildAirportScenePlan(airport = {}) {
  const lat = Number(airport.lat);
  const lon = Number(airport.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return [];

  const elevFt = Number(airport.elevFt);
  const elevM = Number.isFinite(elevFt) ? elevFt * 0.3048 : 0;
  const code = String(airport.code || airport.icao || '')
    .trim()
    .toUpperCase();

  return LAYOUT.map((item) => {
    const asset = AIRPORT_SCENE_ASSETS[item.asset];
    return {
      ...item,
      key: item.asset,
      code,
      url: asset.url,
      lat: lat + item.northM / METERS_PER_DEG_LAT,
      lon: lon + degreesOffset(item.eastM, lat),
      elevM,
      // Keep the bbox centre clear of the apron surface.
      liftM: asset.dimsM[1] / 2 + 0.05,
      dimsM: asset.dimsM,
      label: asset.label,
      author: asset.author,
      license: asset.license,
      source: asset.source,
    };
  });
}

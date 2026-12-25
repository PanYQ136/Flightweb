import { join } from 'node:path';
import { openSkyProxy } from './aircraft/opensky.js';
import { adsbLolProxy } from './aircraft/adsb-lol.js';
import { adsbFiProxy } from './aircraft/adsbfi.js';
import { adsbdbProxy } from './aircraft/enrichment.js';
import { trackBackfillProxies } from './aircraft/tracks.js';
import { openSkyHistoryProxies } from './aircraft/flightHistory.js';
import { airportGroundProxy } from './airport/ground.js';
import { tfrProxy } from './airport/tfr.js';
import { notamProxy } from './airport/notam.js';
import { sourceHealthProxy } from './common/source-health.js';
import { gpuTierProxy } from './common/gpu-tier.js';
import { gpuMetricsProxy } from './common/gpu-metrics.js';
import { terrainHeightsProxy } from './terrain.js';
import { photoProxy, photoMetaProxy } from './aircraft/photo.js';
import { airportDataPhotoProxy } from './aircraft/airportDataImage.js';
import { airportImageProxy } from './aircraft/airportImage.js';
import { trackHistoryProxy } from './aircraft/history.js';
import { variflightProxies } from './aircraft/variflight.js';
import { metarProxy } from './weather/metar.js';
import { tafProxy } from './weather/taf.js';
import { openMeteoProxy } from './weather/openMeteo.js';
import { currentWeatherProxy } from './weather/currentWeather.js';
import { gibsImageryProxy } from './imagery/gibs.js';
import { tiandituImageryProxy } from './imagery/tianditu.js';
import { earthquakesProxy } from './hazards/earthquakes.js';
import { typhoonProxy } from './hazards/typhoon.js';
import { sigmetProxy } from './weather/sigmet.js';
import { hazardAlertsProxy } from './hazards/hazardAlerts.js';
import { spaceWeatherProxy } from './hazards/spaceWeather.js';
import { firesProxy } from './hazards/fires.js';
import { iodaProxy } from './hazards/ioda.js';
import { ssnQuakesProxy } from './hazards/ssn.js';
import { sentinelProxy } from './imagery/sentinel.js';
import { gfsWindProxy } from './weather/gfsWind.js';
import { cloudTilesProxy } from './weather/cloudTiles.js';
import { adsbLolPointProxy } from './aircraft/adsbLolPoint.js';
import { cctvProxy } from './cctv/index.js';

/**
 * Shared ordered list of API proxy plugins for both Vite (dev/preview) and
 * `server.mjs`. Keeping one registry guarantees route precedence stays
 * identical across entry points.
 * @param {{ root?: string }} [options]
 */
export function createApiProxyPlugins({ root } = {}) {
  return [
    openSkyProxy(),
    adsbLolProxy(),
    adsbFiProxy(),
    adsbdbProxy(),
    // 本地历史库须先于在线回填注册：Connect 前缀匹配下，
    // /api/flights/track/local 会被 /api/flights/track 抢先拦截。
    trackHistoryProxy(
      root ? { dbPath: join(root, 'data', 'tracks.db') } : undefined,
    ),
    trackBackfillProxies(),
    openSkyHistoryProxies(),
    variflightProxies(),
    airportGroundProxy(),
    tfrProxy(),
    notamProxy(),
    sourceHealthProxy(),
    gpuTierProxy(root ? { root } : undefined),
    gpuMetricsProxy(),
    terrainHeightsProxy(),
    photoProxy(root ? { root } : undefined),
    // 详情卡照片元数据（只转发 JSON，不落地）；须排在 /api/photo 之后无歧义：
    // Connect 前缀匹配只认 '/api/photo' 与其子路径，不会吞掉 /api/photo-meta。
    photoMetaProxy(),
    airportDataPhotoProxy(),
    airportImageProxy(),
    metarProxy(),
    tafProxy(),
    openMeteoProxy(),
    currentWeatherProxy(),
    gibsImageryProxy(),
    tiandituImageryProxy(),
    earthquakesProxy(),
    typhoonProxy(),
    sigmetProxy(),
    hazardAlertsProxy(),
    spaceWeatherProxy(),
    firesProxy(),
    iodaProxy(),
    ssnQuakesProxy(),
    sentinelProxy(),
    gfsWindProxy(),
    cloudTilesProxy(),
    adsbLolPointProxy(),
    cctvProxy(root ? { root } : undefined),
  ];
}

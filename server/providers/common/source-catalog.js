/**
 * Free/open data-source catalog for FlightWeb.
 *
 * The catalog is the human-readable contract behind /api/sources/health:
 * every entry states how the source is reached (`access`), whether the
 * current build actually has a provider for it (`status`), the upstream
 * licence, and the provider module when one exists. It is deliberately
 * separate from source-chain health so a source can be documented before it
 * has runtime attempts.
 *
 * Access values:
 *  - direct  : browser or server can reach the upstream without a proxy
 *  - proxy   : upstream is only reachable through this project's same-origin
 *              image/data proxy (Wikimedia, Airport-Data image hotlink)
 *  - key     : needs an account/key or written approval
 *  - offline : data is generated/snapshotted into the repository
 *  - blocked : tested and not usable from the target network
 */

export const SOURCE_CATALOG = Object.freeze([
  {
    id: 'tianditu',
    label: '天地图 WMTS',
    capability: 'basemap',
    access: 'direct',
    status: 'active',
    licence: '天地图服务条款（个人非商业）',
    provider: 'server/providers/imagery/tianditu.js',
    notes: '国内直连，底图优先；需要 tk 时由 .env.local 或设置面板提供。',
  },
  {
    id: 'amap-imagery',
    label: '高德影像瓦片',
    capability: 'basemap',
    access: 'direct',
    status: 'active',
    licence: '高德开放平台（个人非商业）',
    provider: 'src/maps（客户端底图）',
    notes: '国内直连，境外清晰影像用 Esri 补充。',
  },
  {
    id: 'esri-world-imagery',
    label: 'Esri World Imagery',
    capability: 'basemap',
    access: 'direct',
    status: 'active',
    licence: 'Esri 非商业使用条款',
    provider: 'src/maps（客户端底图）',
    notes: '境外 0.3–0.5 m 级影像，需保留 Esri 署名。',
  },
  {
    id: 'nasa-gibs',
    label: 'NASA GIBS',
    capability: 'overlay',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain',
    provider: 'server/providers/imagery/gibs.js',
    notes: '可选叠层/兜底，下载慢时不作为主底图。',
  },
  {
    id: 'xplane-gateway',
    label: 'X-Plane Scenery Gateway',
    capability: 'airport-ground',
    access: 'direct',
    status: 'active',
    licence: 'GNU GPL（机场数据）',
    provider: 'server/providers/airport/ground.js',
    notes: '推荐 scenery 的 apt.dat；跑道、滑行道、机坪几何按 ICAO 懒加载。',
  },
  {
    id: 'ourairports',
    label: 'OurAirports',
    capability: 'airport-meta',
    access: 'offline',
    status: 'active',
    licence: 'Public Domain',
    provider: 'tools/build-open-data.mjs',
    notes: '机场/跑道/频率静态分片；上游慢，适合一次拉全量后本地缓存。',
  },
  {
    id: 'openflights',
    label: 'OpenFlights',
    capability: 'route-meta',
    access: 'offline',
    status: 'active',
    licence: 'ODbL（署名 + 相同方式共享）',
    provider: 'tools/build-open-data.mjs',
    notes: '历史航线/航司快照，只作参考，不能当作实时班期。',
  },
  {
    id: 'aviationweather',
    label: 'aviationweather.gov METAR/TAF',
    capability: 'weather',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain',
    provider: 'server/providers/weather/metar.js',
    notes: 'NOAA AWC，无 key；服务端代理解决 CORS。',
  },
  {
    id: 'open-meteo',
    label: 'Open-Meteo',
    capability: 'weather',
    access: 'direct',
    status: 'active',
    licence: 'CC BY 4.0（非商业免费）',
    provider: 'server/providers/weather/openMeteo.js',
    notes: '机场天气补充；不替代 METAR。',
  },
  {
    id: 'opensky',
    label: 'OpenSky Network',
    capability: 'flights',
    access: 'direct',
    status: 'active',
    licence: 'OpenSky 非商业条款',
    provider: 'server/providers/aircraft/opensky.js',
    notes: '实时航班主源；可选 OAuth，失败切 adsb.lol / adsb.fi。',
  },
  {
    id: 'adsb-lol',
    label: 'adsb.lol',
    capability: 'flights',
    access: 'direct',
    status: 'active',
    licence: 'ODbL（数据）',
    provider: 'server/providers/aircraft/adsb-lol.js',
    notes: 'OpenSky 失败时的第一备源。',
  },
  {
    id: 'adsb-fi',
    label: 'adsb.fi',
    capability: 'flights',
    access: 'direct',
    status: 'active',
    licence: 'ODbL（数据）',
    provider: 'server/providers/aircraft/adsbfi.js',
    notes: '第二备源，覆盖和限流与 adsb.lol 不同。',
  },
  {
    id: 'planespotters',
    label: 'Planespotters',
    capability: 'aircraft-photo',
    access: 'direct',
    status: 'active',
    licence: 'Planespotters API 条款（需合规 UA）',
    provider: 'server/providers/aircraft/photo.js',
    notes: '飞机照片主源；服务端 UA 必须带联系 URL/邮箱，图片由官方图床直连。',
  },
  {
    id: 'airport-data',
    label: 'Airport-Data',
    capability: 'aircraft-photo-fallback',
    access: 'proxy',
    status: 'active',
    licence: 'Airport-Data API 条款',
    provider: 'server/providers/aircraft/airportDataImage.js',
    notes:
      '只作飞机照片兜底；机场无图 API，图片有防盗链，必须走 /api/airport-photo 同源代理。',
  },
  {
    id: 'wikimedia',
    label: 'Wikimedia / Wikipedia',
    capability: 'airport-photo',
    access: 'proxy',
    status: 'active',
    licence: 'CC（按文件署名）',
    provider: 'server/providers/aircraft/airportImage.js',
    notes:
      '国内直连不通；机场照片与图片字节统一走 /api/airport-image 同源代理。',
  },
  {
    id: 'faa-tfr',
    label: 'FAA TFR',
    capability: 'airspace-notam',
    access: 'direct',
    status: 'active',
    licence: 'FAA 公共信息（仅美国）',
    provider: 'server/providers/airport/tfr.js',
    notes: '无 key 可用，只覆盖美国 TFR；不是全球 NOTAM，不能冒充机场通告。',
  },
  {
    id: 'faa-notam',
    label: 'FAA NMS NOTAM API',
    capability: 'airport-notam',
    access: 'key',
    status: 'active',
    licence: 'FAA NMS 审批制（仅限获批应用）',
    provider: 'server/providers/airport/notam.js',
    notes:
      'OAuth 客户端凭据由服务端持有；按 ICAO 查询，令牌与结果均缓存。NMS 返回的通告不等同于机场完整官方简报。',
  },
  {
    id: 'usgs-earthquakes',
    label: 'USGS Earthquakes (2.5+ / 24h)',
    capability: 'earthquakes',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (U.S. Geological Survey)',
    provider: 'server/providers/hazards/earthquakes.js',
    notes: 'Direct global 2.5+ / 24h GeoJSON feed with priority preservation.',
  },
  {
    id: 'awc-sigmet',
    label: 'AWC SIGMET (Intl + CONUS)',
    capability: 'aviation-hazards',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NOAA / Aviation Weather Center)',
    provider: 'server/providers/weather/sigmet.js',
    notes: 'Direct international isigmet and CONUS airsigmet JSON feeds.',
  },
  {
    id: 'nhc-typhoon',
    label: 'NOAA NHC Active Storms',
    capability: 'typhoon',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NOAA / National Hurricane Center)',
    provider: 'server/providers/hazards/typhoon.js',
    notes:
      'Same-origin /api/typhoon proxy for CurrentStorms.json; Atlantic and eastern/central Pacific only (no CORS upstream).',
  },
  {
    id: 'ssn-mexico',
    label: 'Mexico SSN Earthquakes (M2.5+ / 24h)',
    capability: 'earthquakes',
    access: 'direct',
    status: 'active',
    licence: 'Servicio Sismológico Nacional, UNAM (public bulletins)',
    provider: 'server/providers/hazards/ssn.js',
    notes:
      'Direct http://www.ssn.unam.mx/sismicidad/ultimos-utc/ bulletin (node:http); fills in Mexican quakes below USGS thresholds.',
  },
  {
    id: 'nasa-firms',
    label: 'NASA FIRMS Active Fire (MODIS C6.1 / 24h)',
    capability: 'fires',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NASA FIRMS)',
    provider: 'server/providers/hazards/fires.js',
    notes:
      'Global MODIS 24h active fire CSV, confidence-filtered; keyless since 2026.',
  },
  {
    id: 'nasa-eonet',
    label: 'NASA EONET Events',
    capability: 'hazard-alerts',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NASA EONET)',
    provider: 'server/providers/hazards/hazardAlerts.js',
    notes:
      'Open natural events (fires, storms, volcanoes…) merged into /api/hazard-alerts.',
  },
  {
    id: 'gdacs',
    label: 'GDACS Disaster Alerts',
    capability: 'hazard-alerts',
    access: 'direct',
    status: 'active',
    licence: 'JRC / UN OCHA (free reuse with attribution)',
    provider: 'server/providers/hazards/hazardAlerts.js',
    notes:
      'Global multi-hazard RSS (EQ excluded to avoid duplicating the earthquakes layer).',
  },
  {
    id: 'nws-alerts',
    label: 'NWS Active Alerts (US)',
    capability: 'hazard-alerts',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NOAA / NWS)',
    provider: 'server/providers/hazards/hazardAlerts.js',
    notes:
      'US weather alerts GeoJSON; kept partial so global feeds stay usable.',
  },
  {
    id: 'noaa-swpc',
    label: 'NOAA SWPC Space Weather',
    capability: 'space-weather',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NOAA / SWPC)',
    provider: 'server/providers/hazards/spaceWeather.js',
    notes: 'Planetary Kp index, solar alerts and latest X-ray flares.',
  },
  {
    id: 'ioda',
    label: 'IODA Internet Outage Detection',
    capability: 'internet-outages',
    access: 'direct',
    status: 'active',
    licence: 'Georgia Tech IODA (open data, attribution)',
    provider: 'server/providers/hazards/ioda.js',
    notes: 'Country-level outage events in the last 24h, mapped to centroids.',
  },
  {
    id: 'element84-earth-search',
    label: 'Element84 Earth Search (STAC)',
    capability: 'sentinel-catalog',
    access: 'direct',
    status: 'active',
    licence: 'STAC metadata open; Sentinel imagery © Copernicus (free, open)',
    provider: 'server/providers/imagery/sentinel.js',
    notes:
      'Primary Sentinel-2 L2A / Sentinel-1 GRD catalogue for /api/sentinel.',
  },
  {
    id: 'copernicus-dataspace',
    label: 'Copernicus Dataspace STAC',
    capability: 'sentinel-catalog',
    access: 'direct',
    status: 'active',
    licence: 'Sentinel imagery © Copernicus (free, open)',
    provider: 'server/providers/imagery/sentinel.js',
    notes: 'Fallback catalogue when Element84 fails or has no scene.',
  },
  {
    id: 'noaa-nomads-gfs',
    label: 'NOAA GFS 10 m Wind (NOMADS)',
    capability: 'gfs-wind',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NOAA NCEP / NOMADS)',
    provider: 'server/providers/weather/gfsWind.js',
    notes:
      'GRIB2 1° wind field decoded server-side; newest run + 3h time slider.',
  },
  {
    id: 'noaa-nowcoast-gmgsi',
    label: 'NOAA nowCOAST GMGSI Cloud Mosaic',
    capability: 'cloud-imagery',
    access: 'direct',
    status: 'active',
    licence: 'Public Domain (NOAA NESDIS / nowCOAST)',
    provider: 'server/providers/weather/cloudTiles.js',
    notes:
      'Hourly global IR/visible mosaic via WMS GetMap, proxied as z0–z6 tiles.',
  },
  {
    id: 'adsb-lol-point',
    label: 'adsb.lol Point ADS-B (free, no key)',
    capability: 'flights',
    access: 'direct',
    status: 'active',
    licence: 'ODbL 1.0 (adsb.lol community network)',
    provider: 'server/providers/aircraft/adsbLolPoint.js',
    notes:
      'Free keyless replacement for the paid airplanes.live point query: /api/adsb-lol-point?lat&lon&r, ADS-B Exchange v2 schema.',
  },
  {
    id: 'cctv-public-cams',
    label: '公共摄像头（OSIRIS CCTV 适配器移植）',
    capability: 'cctv',
    access: 'direct',
    status: 'active',
    licence: '各摄像头发布机构公开画面（按源标注）',
    provider: 'server/providers/cctv/index.js',
    notes:
      '约 200 个逐源适配器打包为 server/providers/cctv/generated/osirisCctv.mjs；直连各交通厅/市政摄像头源头站，不经 osirisai.live。',
  },
]);

/** Catalog plus a compact count for diagnostics clients. */
export function sourceCatalogSnapshot() {
  const counts = { total: SOURCE_CATALOG.length, active: 0, proxy: 0 };
  for (const item of SOURCE_CATALOG) {
    if (item.status === 'active') counts.active += 1;
    if (item.access === 'proxy') counts.proxy += 1;
  }
  return { counts, sources: SOURCE_CATALOG };
}

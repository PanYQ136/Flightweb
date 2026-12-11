import * as Cesium from 'cesium';

// Attribution and service rights are documented in docs/data-sources-p2-12.md.
// G-5: the former createOsmImagery / createEsriImagery / ESRI_ATTRIBUTION_HTML
// exports had zero references anywhere in the repo and were removed.

// ── P2-12 底图策略 ─────────────────────────────────────────────────────
// 默认 esri：全球统一使用 Esri World Imagery，国内可直连；设置中仍可切
// 天地图 / 高德 / auto。auto 才有「高德境内 + Esri 境外 z≥8」互斥；自用不商用。
// 无 key / 显式 ?basemap=gibs 时用 NASA GIBS（公有领域，仅要求署名）。
// GIBS 代价：Blue Marble 最高 8 级（约 1 km/像素），城市级放大不如商业卫星。
const GIBS_BLUE_MARBLE_LAYER = 'BlueMarble_ShadedRelief_Bathymetry';
const GIBS_ATTRIBUTION_HTML =
  'Imagery: NASA Blue Marble · NASA EOSDIS GIBS (public domain)';
const ION_ATTRIBUTION_HTML = 'Imagery: Cesium ion World Imagery · Bing Maps';
const AMAP_CREDIT_TEXT = 'Imagery: AutoNavi (AMap) satellite · GCJ-02';
const ESRI_CREDIT_TEXT = 'Imagery: Esri World Imagery · Esri, Maxar, Earthstar';
const TIANDITU_CREDIT_TEXT = 'Imagery: 天地图 WGS84 · 国家地理信息公共服务平台';
const TIANDITU_ATTRIBUTION_HTML =
  '<a href="https://www.tianditu.gov.cn/" target="_blank" rel="noopener">天地图 · 国家地理信息公共服务平台</a>';
/**
 * 天地图官方影像：img_c 为经纬度投影（WGS84/CGCS2000，EPSG:4326），
 * img_w 为球面墨卡托（EPSG:3857）；二者都需 tk，且注记层为 cia_c/cia_w。
 * 本工程选用 img_c 以和 WGS84 矢量叠加完全对齐。
 */
export const TIANDITU_LAYER = 'img_c';
export const TIANDITU_ANNOTATION_LAYER = 'cia_c';
export const TIANDITU_WMTS_LAYER = 'img';
export const TIANDITU_WMTS_ANNOTATION_LAYER = 'cia';
export const TIANDITU_TILE_MATRIX_SET = 'c';
/**
 * 天地图 TileMatrix 标识从 1 开始（1=2×1 世界，18=最高级），
 * Cesium GeographicTilingScheme 的 level 从 0 开始；两者相差 1。
 * URL 中由 customTags 把 Cesium level 转成 1-based TileMatrix。
 */
const TIANDITU_TILE_MATRIX_LABELS = Array.from({ length: 18 }, (_, index) =>
  String(index + 1),
);
export const TIANDITU_MAXIMUM_LEVEL = TIANDITU_TILE_MATRIX_LABELS.length - 1;
/** 设置面板手动底图模式的持久化键（tianditu / auto / amap / esri）。 */
export const BASEMAP_MODE_STORAGE_KEY = 'gev:basemap-mode';
export const DEFAULT_BASEMAP_MODE = 'esri';
export const BASEMAP_MODES = ['tianditu', 'auto', 'amap', 'esri'];

function createGigsImagery() {
  return new Cesium.WebMapTileServiceImageryProvider({
    url: '/api/imagery/gibs/' + `{TileMatrix}/{TileRow}/{TileCol}.jpeg`,
    layer: GIBS_BLUE_MARBLE_LAYER,
    style: 'default',
    format: 'image/jpeg',
    tileMatrixSetID: 'GoogleMapsCompatible_Level8',
    tilingScheme: new Cesium.WebMercatorTilingScheme(),
    maximumLevel: 8,
    credit: GIBS_ATTRIBUTION_HTML,
  });
}

function createIonImagery(style, accessToken) {
  accessToken = String(accessToken || '').trim();
  if (!accessToken) throw new Error('Ion imagery requires an explicit token');
  if (
    style === Cesium.IonWorldImageryStyle.AERIAL ||
    style === Cesium.IonWorldImageryStyle.AERIAL_WITH_LABELS
  ) {
    return createBingIonImagery(style, accessToken);
  }
  return Cesium.IonImageryProvider.fromAssetId(style, { accessToken });
}

async function createBingIonImagery(style, accessToken) {
  const endpoint = await new Cesium.Resource({
    url: `https://api.cesium.com/v1/assets/${style}/endpoint`,
    queryParameters: { access_token: accessToken },
  }).fetchJson();
  if (
    endpoint?.type !== 'IMAGERY' ||
    endpoint.externalType !== 'BING' ||
    typeof endpoint.options?.url !== 'string'
  ) {
    throw new Error('Ion world imagery did not return a Bing imagery endpoint');
  }
  // Bing otherwise follows the page's HTTP scheme on localhost. Resolve its
  // ion-issued credentials through public APIs so tiles use HTTPS without
  // weakening CSP, changing SDK defaults or touching provider internals.
  const { url, ...options } = endpoint.options;
  const provider = await Cesium.BingMapsImageryProvider.fromUrl(url, {
    ...options,
    tileProtocol: 'https',
  });
  const ionCredits = (endpoint.attributions ?? []).map(
    ({ html, collapsible }) => new Cesium.Credit(html, collapsible === false),
  );
  const getTileCredits = provider.getTileCredits.bind(provider);
  provider.getTileCredits = (x, y, level) => [
    ...ionCredits,
    ...(getTileCredits(x, y, level) ?? []),
  ];
  return provider;
}

/**
 * 天地图官方 WMTS 影像。`img_c`（经纬度投影）的 TileMatrixSet=c，
 * 与 Cesium 的 GeographicTilingScheme 一致；`img_w` 才是 WebMercator。
 * 注意 KVP 的 `LAYER` 是 capabilities 里的 `img`/`cia`，不是 URL 路径
 * 的 `img_c`/`cia_c`；TileMatrix 为 1-based，Cesium level 0 对应 1。
 * 官方服务强制 tk，缺失时请勿发请求（无 tk 会返回 HTTP 418）。
 */
export function createTiandituImagery(
  accessKey = '',
  { annotation = false } = {},
) {
  const key = String(accessKey || '').trim();
  if (!key) throw new Error('Tianditu imagery requires a tk key');
  const wmtsLayer = annotation
    ? TIANDITU_WMTS_ANNOTATION_LAYER
    : TIANDITU_WMTS_LAYER;
  // 浏览器同源代理隐藏 tk 并规避天地图对浏览器 UA 的 403；代理按 1-based
  // TileMatrix 转发，Cesium level 0 对应 TileMatrix 1。
  return new Cesium.UrlTemplateImageryProvider({
    url: `/api/imagery/tianditu/${wmtsLayer}/{TILEMATRIX}/{y}/{x}.jpg`,
    customTags: {
      // 官方 TileMatrix 为 1-based；Cesium level 为 0-based。
      TILEMATRIX: (_provider, _x, _y, level) => String(level + 1),
    },
    tilingScheme: new Cesium.GeographicTilingScheme(),
    maximumLevel: TIANDITU_MAXIMUM_LEVEL,
    credit: TIANDITU_ATTRIBUTION_HTML,
    enablePickFeatures: false,
  });
}

export function createTiandituLayers(accessKey) {
  return [
    {
      source: 'tianditu',
      role: 'base',
      provider: createTiandituImagery(accessKey),
      credit: TIANDITU_CREDIT_TEXT,
    },
    {
      source: 'tianditu',
      role: 'labels',
      provider: createTiandituImagery(accessKey, { annotation: true }),
      credit: TIANDITU_CREDIT_TEXT,
    },
  ];
}

function fallbackGibsResult() {
  return {
    source: 'gibs',
    initialSource: 'gibs',
    layers: [
      {
        source: 'gibs',
        provider: createGigsImagery(),
        credit: GIBS_ATTRIBUTION_HTML,
      },
    ],
    credit: GIBS_ATTRIBUTION_HTML,
    sources: ['gibs'],
    switchable: false,
  };
}

function pickInitialSource(choice, sources) {
  if (choice === 'amap' && sources.includes('amap')) return 'amap';
  if (choice === 'esri' && sources.includes('esri')) return 'esri';
  if (choice === 'tianditu' && sources.includes('tianditu')) return 'tianditu';
  if (choice === 'auto') {
    if (sources.includes('amap')) return 'amap';
    if (sources.includes('tianditu')) return 'tianditu';
    if (sources.includes('esri')) return 'esri';
  }
  return sources[0];
}

/**
 * 解析唯一启用的底图。默认 esri：直接使用 Esri World Imagery（全球、
 * 国内可直连）；配置天地图/高德时仍保留可切换层，但初始源仍是 Esri。
 * auto：境内优先高德（无高德时天地图），境外 z≥8 用 Esri。
 */
export async function resolveBaseImagery({
  prefer = DEFAULT_BASEMAP_MODE,
  ionToken = '',
  amapKey = '',
  tiandituKey = '',
} = {}) {
  const choice = String(prefer || DEFAULT_BASEMAP_MODE).toLowerCase();
  if (choice === 'ion') {
    if (String(ionToken || '').trim()) {
      try {
        const provider = await createIonImagery(
          Cesium.IonWorldImageryStyle.AERIAL_WITH_LABELS,
          ionToken,
        );
        return {
          source: 'ion',
          initialSource: 'ion',
          layers: [{ source: 'ion', provider, credit: ION_ATTRIBUTION_HTML }],
          credit: ION_ATTRIBUTION_HTML,
          sources: ['ion'],
          switchable: false,
        };
      } catch (error) {
        console.warn(
          '[imagery] Cesium ion 底图不可用，回退 NASA GIBS：',
          error?.message || error,
        );
      }
    } else {
      console.warn('[imagery] 请求 ion 底图但未配置 token，回退 NASA GIBS');
    }
    return fallbackGibsResult();
  }
  if (choice === 'gibs') return fallbackGibsResult();

  const hasAmap = Boolean(String(amapKey || '').trim());
  const hasTianditu = Boolean(String(tiandituKey || '').trim());
  const layers = [];
  if (hasTianditu) layers.push(...createTiandituLayers(tiandituKey));
  if (hasAmap) {
    layers.push({
      source: 'amap',
      role: 'base',
      provider: createAmapSatelliteImagery(amapKey),
      credit: AMAP_CREDIT_TEXT,
    });
  }
  // 手动 Esri 或任一境内源存在时保留 Esri 兜底层；否则保持原有 GIBS 回退。
  if (hasAmap || hasTianditu || choice === 'esri') {
    layers.push({
      source: 'esri',
      role: 'base',
      provider: createEsriGlobalSatelliteImagery(),
      credit: ESRI_CREDIT_TEXT,
    });
  }
  if (layers.length === 0) {
    if (choice === 'amap') {
      console.warn('[imagery] 请求高德底图但未配置 key，回退 NASA GIBS');
    } else if (choice === 'tianditu') {
      console.warn(
        '[imagery] 请求天地图但未配置 VITE_TIANDITU_ENABLED，回退可用底图',
      );
    }
    return fallbackGibsResult();
  }
  const sources = [...new Set(layers.map((layer) => layer.source))];
  const initialSource = pickInitialSource(choice, sources);
  const active =
    layers.find((layer) => layer.source === initialSource) || layers[0];
  return {
    source: active.source,
    initialSource: active.source,
    switchable: sources.length > 1,
    layers,
    credit: active.credit,
    sources,
  };
}

// ── 高德卫星影像（GCJ-02 瓦片，auto 模式境内层）────────────────────────

const AMAP_ATTRIBUTION_HTML =
  'China satellite imagery: © AutoNavi (AMap) / 高德地图 (GCJ-02)';

/**
 * 高德卫星影像（style=6 瓦片，GCJ-02）。
 *
 * 中国大陆网络环境下 Google 3D Tiles 不可达，用高德卫星瓦片作为境内层。
 * 注意：瓦片为 GCJ-02 datum，WGS-84 矢量叠加层在高倍下会有固有偏移
 * （所有中国大陆底图皆如此）；DATA_SOURCES.md 的 AMap 行已声明该取舍。
 */
function createAmapSatelliteImagery(accessKey = '') {
  const key = String(accessKey || '').trim();
  return new Cesium.UrlTemplateImageryProvider({
    url:
      'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}' +
      (key ? `&key=${encodeURIComponent(key)}` : ''),
    subdomains: ['1', '2', '3', '4'],
    maximumLevel: 18,
    credit: AMAP_ATTRIBUTION_HTML,
    enablePickFeatures: false,
  });
}

// ── 全球影像回退层（2026-11-20 实测口径，2026-11-21 包络修订）────────────
// 高德卫星在境外 z≥8 返回"此区域无卫星图"占位瓦片（HTTP 200、4235B PNG，
// 东京/首尔/伦敦/纽约等实测一致），z≤7 才有真实低清影像。因此增加 Esri
// World_Imagery 层与高德互斥切换（viewer.js 在 moveEnd 事件里切 show，
// 非 alpha 叠加）：境内只请求高德，境外 z≥8 只请求 Esri，境外 z≤7 仍用
// 高德低清；同一时刻只有一层发瓦片请求，启动路径请求量不变。
// 境内判定用贴近中国陆域边界的多边形（含海南岛、台湾岛与港澳沿海凸出），
// 替代旧粗矩形 73–136E/17–54N——旧矩形把首尔/乌兰巴托等境外区误判为境内，
// 导致这些区域放大后仍显示高德占位瓦片。
// 域名用 server.arcgisonline.com（services 子域在本网络实测不可达）。
const ESRI_GLOBAL_ATTRIBUTION_HTML =
  'Global imagery: Powered by Esri — Source: Esri, Maxar, Earthstar Geographics';

function createEsriGlobalSatelliteImagery() {
  return new Cesium.UrlTemplateImageryProvider({
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maximumLevel: 18,
    credit: ESRI_GLOBAL_ATTRIBUTION_HTML,
    enablePickFeatures: false,
  });
}

// 中国陆域边界近似多边形（[lon, lat]，逆时针）。顶点为手工近似并整体略向
// 境外放宽（宁可境外边境带误用高德，不可误遮境内）；港澳台按主权口径纳入。
// 精度取舍：边界城市（漠河/抚远/喀什/瑞丽/东兴/珲春/丹东/大连）经单测覆盖；
// 争议地段的画法不代表立场，仅保证境内城市全部命中。
const CHINA_MAINLAND_RING = [
  [135.1, 48.6],
  [134.0, 48.5],
  [133.0, 48.1],
  [131.0, 47.8],
  [128.0, 49.6],
  [126.0, 51.2],
  [123.5, 53.7],
  [121.5, 53.5],
  [120.0, 52.4],
  [119.3, 50.3],
  [117.9, 49.6],
  [116.7, 49.9],
  [115.6, 48.0],
  [113.6, 45.0],
  [111.9, 45.1],
  [109.0, 42.6],
  [105.0, 41.9],
  [101.0, 42.6],
  [96.5, 42.8],
  [93.5, 45.0],
  [90.9, 45.3],
  [90.0, 46.5],
  [88.5, 48.5],
  [87.9, 49.3],
  [86.6, 48.5],
  [85.0, 47.0],
  [82.6, 45.6],
  [82.3, 45.5],
  [80.2, 45.1],
  [79.9, 44.9],
  [76.9, 41.1],
  [75.0, 40.6],
  [73.6, 39.5],
  [74.0, 38.6],
  [74.9, 37.3],
  [75.9, 36.7],
  [76.2, 35.9],
  [78.0, 35.6],
  [78.9, 34.3],
  [79.5, 32.7],
  [78.8, 31.3],
  [80.2, 30.6],
  [81.2, 30.4],
  [82.2, 30.1],
  [84.0, 28.9],
  [85.9, 28.3],
  [87.1, 27.9],
  [88.9, 27.4],
  [89.7, 28.1],
  [91.1, 27.8],
  [92.1, 27.9],
  [93.5, 28.5],
  [94.5, 28.9],
  [96.6, 28.7],
  [97.5, 28.2],
  [98.7, 27.6],
  [98.2, 25.5],
  [97.5, 24.2],
  [98.5, 23.0],
  [99.5, 22.1],
  [101.1, 21.0],
  [101.9, 21.1],
  [102.2, 22.5],
  [103.4, 22.7],
  [104.6, 22.9],
  [105.4, 23.4],
  [106.8, 22.9],
  [108.05, 21.4],
  [109.2, 21.4],
  [110.4, 20.3],
  [110.7, 21.4],
  [113.5, 22.0],
  [113.85, 22.15],
  [114.0, 22.05],
  [114.45, 22.15],
  [114.6, 22.6],
  [116.8, 23.3],
  [118.2, 24.4],
  [119.7, 26.0],
  [120.8, 27.9],
  [122.2, 30.0],
  [121.9, 31.4],
  [121.0, 32.7],
  [120.3, 34.4],
  [119.9, 35.1],
  [120.9, 36.4],
  [122.6, 37.4],
  [121.0, 37.8],
  [119.2, 37.4],
  [118.0, 38.2],
  [117.7, 38.9],
  [119.9, 39.9],
  [121.5, 40.9],
  [121.1, 39.5],
  [121.15, 38.7],
  [121.9, 38.9],
  [122.3, 39.5],
  [123.1, 39.8],
  [124.4, 40.0],
  [125.5, 40.9],
  [126.7, 41.5],
  [128.1, 41.4],
  [128.3, 42.1],
  [129.7, 42.5],
  [130.7, 42.3],
  [130.7, 42.9],
  [131.2, 43.4],
  [131.1, 44.9],
  [132.0, 45.4],
  [133.2, 45.2],
  [134.4, 47.9],
];

const HAINAN_RING = [
  [108.6, 19.9],
  [109.3, 20.2],
  [110.6, 20.2],
  [111.1, 19.6],
  [110.5, 18.6],
  [109.5, 18.1],
  [108.6, 19.0],
];

const TAIWAN_RING = [
  [120.0, 22.9],
  [120.7, 24.6],
  [121.5, 25.4],
  [122.1, 25.1],
  [121.8, 23.9],
  [121.0, 21.8],
  [120.1, 22.4],
];

const CHINA_COVERAGE_RINGS = [CHINA_MAINLAND_RING, HAINAN_RING, TAIWAN_RING];

// 射线法点在多边形内判定（偶奇规则，环无需闭合）。
function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    ) {
      inside = !inside;
    }
  }
  return inside;
}

function inChinaCoverage(lon, lat) {
  return CHINA_COVERAGE_RINGS.some((ring) => pointInRing(lon, lat, ring));
}

/** 用户定位是否落在中国陆域覆盖多边形内（含海南、台湾与港澳沿海）。 */
export function isChinaLocation(lonDeg, latDeg) {
  return (
    Number.isFinite(lonDeg) &&
    Number.isFinite(latDeg) &&
    inChinaCoverage(lonDeg, latDeg)
  );
}

/**
 * 境外底图切换判定：z≥8 且视图中心不在中国陆域多边形内 → 用 Esri 真影像；
 * 其余（境内任意级别 / 境外 z≤7）→ 用高德。z≤7 全球高德都有真实低清影像。
 * 粒度为"当前视图中心"，跨国界视图整体切换，属已知取舍（记 DATA_SOURCES）。
 * 非法坐标保守回落高德（与启动路径一致，不影响冷启动口径）。
 */
export function shouldUseEsriForCenter(centerLonDeg, centerLatDeg, level) {
  if (level < 8) return false;
  if (!Number.isFinite(centerLonDeg) || !Number.isFinite(centerLatDeg)) {
    return false;
  }
  return !inChinaCoverage(centerLonDeg, centerLatDeg);
}

/**
 * 由相机高度估算当前瓦片级别（近似，仅供底图切换阈值用，不参与渲染）。
 * 可见地面跨度 ≈ 相机高度 × 2·tan(fov/2)，Cesium 默认 fov 60° → 系数 ≈ 1.155；
 * 米/像素 = 跨度 / 视口高；level = log2(赤道周长 / (256 × 米/像素))。
 * 实测对齐：8000m→z14、250000m→z9、12000000m→z3（高德境外占位边界 z8）。
 */
export function estimateTileLevel(cameraHeightM, viewportHeightPx = 800) {
  const groundSpanM = Math.max(1, cameraHeightM) * 1.155;
  const metersPerPixel = groundSpanM / Math.max(1, viewportHeightPx);
  const level = Math.log2(40075016.686 / (256 * metersPerPixel));
  return Math.max(0, Math.min(18, Math.round(level)));
}

/**
 * 画质设置的单一事实源：分组、默认值、范围、依赖、格式化和持久化清洗。
 *
 * 这里刻意不 import Cesium：schema 可在 node --test 中直接验证；真正写
 * Viewer/Scene 的官方属性在 apply.js。所有分组 id 与 UI 的二级页一一对应。
 */
export const QUALITY_STORAGE_KEY = 'gev:quality-settings-v1';
export const QUALITY_SETTINGS_VERSION = 1;

const option = (value, zh, en) => ({ value, zh, en });

const wheel = (base) => ({ type: 'wheel', ...base });
const slider = (base) => ({ type: 'slider', ...base });
const toggle = (base) => ({ type: 'switch', ...base });
const info = (base) => ({ type: 'info', ...base });

export const QUALITY_SECTIONS = [
  {
    id: 'basic',
    zh: '基础项',
    en: 'Basics',
    hintZh: '抗锯齿、瓦片缓存、分辨率与帧率',
    hintEn: 'Anti-aliasing, tile cache, resolution and frame rate',
    rows: [
      wheel({
        id: 'antiAliasing',
        key: 'antiAliasing',
        zh: '抗锯齿',
        en: 'Anti-aliasing',
        default: (p) =>
          p.rtx3060 ? 'msaa4' : p.gpuTier === 'low' ? 'off' : 'fxaa',
        options: [
          option('off', '关闭', 'Off'),
          option('fxaa', 'FXAA', 'FXAA'),
          option('msaa2', 'MSAA 2×', 'MSAA 2×'),
          option('msaa4', 'MSAA 4×', 'MSAA 4×'),
          option('msaa4fxaa', 'MSAA 4× + FXAA', 'MSAA 4× + FXAA'),
        ],
        hintZh: 'MSAA 使用 WebGL2 多重采样；FXAA 为后处理抗锯齿，更省 GPU。',
        hintEn:
          'MSAA uses WebGL2 multisampling; FXAA is a cheaper post effect.',
        capability: 'msaa',
      }),
      slider({
        id: 'tileCacheSize',
        key: 'tileCacheSize',
        zh: '图层瓦片',
        en: 'Tile cache',
        default: 100,
        min: 50,
        max: 2000,
        step: 50,
        unit: ' 张',
        hintZh: '地形与影像瓦片缓存数量；越大越吃显存，回看细节更快。',
        hintEn:
          'Terrain/imagery tile cache; larger uses more VRAM but revisits faster.',
      }),
      slider({
        id: 'resolutionScale',
        key: 'resolutionScale',
        zh: '分辨率',
        en: 'Resolution',
        default: 1,
        min: 0.5,
        max: 2,
        step: 0.05,
        decimals: 2,
        unit: '×',
        hintZh:
          '渲染分辨率倍率；1× 为 CSS 像素，设备像素渲染已在 RTX 起点开启。',
        hintEn:
          'Render resolution scale; 1× is CSS pixels, device pixels start on RTX.',
      }),
      wheel({
        id: 'targetFrameRate',
        key: 'targetFrameRate',
        zh: '帧率',
        en: 'Frame rate',
        default: 60,
        options: [
          option(30, '30 fps', '30 fps'),
          option(60, '60 fps', '60 fps'),
          option(90, '90 fps', '90 fps'),
          option(120, '120 fps', '120 fps'),
        ],
        hintZh: 'Viewer targetFrameRate；与显示器刷新率取较低值。',
        hintEn: 'Viewer targetFrameRate; capped by the display refresh rate.',
      }),
    ],
  },
  {
    id: 'shadows',
    zh: '阴影与光照',
    en: 'Shadows & lighting',
    hintZh: '阴影贴图、地形光照与太阳时间',
    hintEn: 'Shadow map, terrain lighting and sun time',
    rows: [
      toggle({
        id: 'shadowsEnabled',
        key: 'shadowsEnabled',
        zh: '阴影开关',
        en: 'Shadows',
        default: false,
        hintZh: '关闭时阴影贴图尺寸、软阴影、最大距离、浓度全部禁用。',
        hintEn: 'When off, all shadow-map children are disabled.',
      }),
      wheel({
        id: 'shadowMapSize',
        key: 'shadowMapSize',
        zh: '阴影贴图尺寸',
        en: 'Shadow map size',
        default: 2048,
        options: [
          option(512, '512 px', '512 px'),
          option(1024, '1024 px', '1024 px'),
          option(2048, '2048 px', '2048 px'),
          option(4096, '4096 px', '4096 px'),
        ],
        dependsOn: [{ key: 'shadowsEnabled', equals: true }],
        hintZh: '每张级联阴影贴图的边长；4096 更清晰但更吃显存。',
        hintEn:
          'Per-cascade shadow map size; 4096 is sharper but uses more VRAM.',
      }),
      toggle({
        id: 'softShadows',
        key: 'softShadows',
        zh: '软阴影',
        en: 'Soft shadows',
        default: false,
        dependsOn: [{ key: 'shadowsEnabled', equals: true }],
        hintZh: 'PCF 过滤，边缘更柔和，多一次纹理采样。',
        hintEn: 'PCF filtering; softer edges at extra texture reads.',
      }),
      slider({
        id: 'shadowMaximumDistance',
        key: 'shadowMaximumDistance',
        zh: '阴影最大距离',
        en: 'Shadow max distance',
        default: 50000,
        min: 10000,
        max: 500000,
        step: 10000,
        unit: ' m',
        dependsOn: [{ key: 'shadowsEnabled', equals: true }],
        hintZh: '级联阴影覆盖的最大距离；越大阴影越远、精度越低。',
        hintEn:
          'Maximum cascaded-shadow distance; larger is farther but coarser.',
      }),
      slider({
        id: 'shadowDarkness',
        key: 'shadowDarkness',
        zh: '阴影浓度',
        en: 'Shadow darkness',
        default: 0.3,
        min: 0,
        max: 1,
        step: 0.01,
        decimals: 2,
        dependsOn: [{ key: 'shadowsEnabled', equals: true }],
        hintZh: 'ShadowMap.darkness，0 为无阴影，1 为全黑。',
        hintEn: 'ShadowMap.darkness; 0 none, 1 fully dark.',
      }),
      toggle({
        id: 'terrainLighting',
        key: 'terrainLighting',
        zh: '地形光照',
        en: 'Terrain lighting',
        default: false,
        hintZh: 'Globe.enableLighting；关闭时顶点阴影、太阳动态光照禁用。',
        hintEn:
          'Globe.enableLighting; off disables the dependent lighting controls.',
      }),
      slider({
        id: 'vertexShadowDarkness',
        key: 'vertexShadowDarkness',
        zh: '顶点阴影强度',
        en: 'Vertex shadow strength',
        default: 0.3,
        min: 0,
        max: 1,
        step: 0.01,
        decimals: 2,
        dependsOn: [{ key: 'terrainLighting', equals: true }],
        hintZh: 'Globe.vertexShadowDarkness，仅地形光照开启时生效。',
        hintEn:
          'Globe.vertexShadowDarkness; effective only with terrain lighting.',
      }),
      toggle({
        id: 'sunLighting',
        key: 'sunLighting',
        zh: '太阳光源',
        en: 'Sun lighting',
        default: false,
        dependsOn: [{ key: 'terrainLighting', equals: true }],
        hintZh: '地形/大气动态光照使用太阳方向。',
        hintEn:
          'Dynamic terrain/atmosphere lighting follows the sun direction.',
      }),
      slider({
        id: 'sunTime',
        key: 'sunTime',
        zh: '时间日照',
        en: 'Sun time',
        default: 12,
        min: 0,
        max: 24,
        step: 0.5,
        decimals: 1,
        unit: ' 时',
        dependsOn: [{ key: 'terrainLighting', equals: true }],
        hintZh: '设置 Viewer 时钟的当天时刻，用于太阳高度角与晨昏变化。',
        hintEn: 'Sets the viewer clock hour for sun elevation and twilight.',
      }),
    ],
  },
  {
    id: 'texture',
    zh: '纹理过滤',
    en: 'Texture filtering',
    hintZh: '各向异性、采样模式与压缩能力',
    hintEn: 'Anisotropy, sampling and compression capability',
    rows: [
      toggle({
        id: 'anisotropicFiltering',
        key: 'anisotropicFiltering',
        zh: '各向异性过滤',
        en: 'Anisotropic filtering',
        default: true,
        restart: true,
        hintZh:
          '官方 ContextOptions.allowTextureFilterAnisotropic，需刷新后生效。',
        hintEn:
          'Official ContextOptions.allowTextureFilterAnisotropic; reload to apply.',
      }),
      wheel({
        id: 'textureMinFilter',
        key: 'textureMinFilter',
        zh: '纹理缩小采样',
        en: 'Minification filter',
        default: 'linear',
        options: [
          option('linear', '线性', 'Linear'),
          option('nearest', '最近邻', 'Nearest'),
        ],
        hintZh: '逐层设置 ImageryLayer.minificationFilter，立即生效。',
        hintEn:
          'Per-layer ImageryLayer.minificationFilter; applies immediately.',
      }),
      wheel({
        id: 'textureMagFilter',
        key: 'textureMagFilter',
        zh: '纹理放大采样',
        en: 'Magnification filter',
        default: 'linear',
        options: [
          option('linear', '线性', 'Linear'),
          option('nearest', '最近邻', 'Nearest'),
        ],
        hintZh: '逐层设置 ImageryLayer.magnificationFilter，立即生效。',
        hintEn:
          'Per-layer ImageryLayer.magnificationFilter; applies immediately.',
      }),
      info({
        id: 'textureCompression',
        key: 'textureCompression',
        zh: '纹理压缩',
        en: 'Texture compression',
        capability: 'compressedTextures',
        hintZh:
          'Cesium 自动选择浏览器支持的压缩纹理；此处显示官方能力探测结果。',
        hintEn:
          'Cesium picks a browser-supported format; this reports official capability probes.',
      }),
    ],
  },
  {
    id: 'atmosphere',
    zh: '大气、天空与雾效',
    en: 'Atmosphere, sky & fog',
    hintZh: 'HDR、散射、雾、色调映射与伽马',
    hintEn: 'HDR, scattering, fog, tone mapping and gamma',
    rows: [
      toggle({
        id: 'hdr',
        key: 'hdr',
        zh: 'HDR',
        en: 'HDR',
        default: false,
        capability: 'hdr',
        hintZh: '高动态范围渲染；关闭时色调映射与伽马校正禁用。',
        hintEn: 'High dynamic range; off disables tone mapping and gamma.',
      }),
      toggle({
        id: 'skyAtmosphere',
        key: 'skyAtmosphere',
        zh: 'SkyAtmosphere散射',
        en: 'SkyAtmosphere',
        default: true,
        hintZh: 'Scene.skyAtmosphere.show；关闭时天空散射消失。',
        hintEn: 'Scene.skyAtmosphere.show; off removes sky scattering.',
      }),
      toggle({
        id: 'fog',
        key: 'fog',
        zh: 'Fog',
        en: 'Fog',
        default: true,
        hintZh: 'Scene.fog.enabled；关闭时雾密度禁用。',
        hintEn: 'Scene.fog.enabled; off disables fog density.',
      }),
      slider({
        id: 'fogDensity',
        key: 'fogDensity',
        zh: '雾密度',
        en: 'Fog density',
        default: 0.0002,
        min: 0,
        max: 0.01,
        step: 0.0001,
        decimals: 4,
        dependsOn: [{ key: 'fog', equals: true }],
        hintZh: 'Scene.fog.density，越大雾越浓；默认接近晴空。',
        hintEn: 'Scene.fog.density; larger is denser; default is near-clear.',
      }),
      wheel({
        id: 'toneMapping',
        key: 'toneMapping',
        zh: '色调映射',
        en: 'Tone mapping',
        default: 'ACES',
        options: [
          option('REINHARD', 'Reinhard', 'Reinhard'),
          option('MODIFIED_REINHARD', 'Modified Reinhard', 'Modified Reinhard'),
          option('FILMIC', 'Filmic', 'Filmic'),
          option('ACES', 'ACES', 'ACES'),
          option('PBR_NEUTRAL', 'PBR Neutral', 'PBR Neutral'),
        ],
        dependsOn: [{ key: 'hdr', equals: true }],
        hintZh: '仅 HDR 开启时生效；与后处理组的色调映射是同一设置。',
        hintEn:
          'Only effective with HDR; same setting as the post-processing group.',
      }),
      slider({
        id: 'gamma',
        key: 'gamma',
        zh: '伽马校正',
        en: 'Gamma',
        default: 2.2,
        min: 1,
        max: 3,
        step: 0.05,
        decimals: 2,
        dependsOn: [{ key: 'hdr', equals: true }],
        hintZh: 'Scene.gamma；仅 HDR 开启时使用。',
        hintEn: 'Scene.gamma; only used when HDR is on.',
      }),
      slider({
        id: 'atmosphereMieAnisotropy',
        key: 'atmosphereMieAnisotropy',
        zh: '散射各向异性',
        en: 'Mie anisotropy',
        default: 0.9,
        min: -1,
        max: 1,
        step: 0.05,
        decimals: 2,
        hintZh: 'SkyAtmosphere.atmosphereMieAnisotropy，合法范围 -1.0–1.0。',
        hintEn: 'SkyAtmosphere.atmosphereMieAnisotropy; valid range -1.0–1.0.',
      }),
    ],
  },
  {
    id: 'terrain',
    zh: '地形画质',
    en: 'Terrain quality',
    hintZh: 'SSE、夸张系数、水遮罩与水面',
    hintEn: 'SSE, exaggeration, water mask and water effect',
    rows: [
      slider({
        id: 'globeSse',
        key: 'globeSse',
        zh: 'maximumScreenSpaceError',
        en: 'Terrain SSE',
        default: (p) =>
          p.maximumScreenSpaceError ??
          (p.rtx3060 ? 1 : p.gpuTier === 'low' ? 4 : 2),
        min: 0.5,
        max: 16,
        step: 0.5,
        decimals: 1,
        hintZh: 'Globe.maximumScreenSpaceError；越小越细，1 为 RTX 3060 起点。',
        hintEn: 'Globe.maximumScreenSpaceError; lower is finer; 1 on RTX 3060.',
      }),
      slider({
        id: 'verticalExaggeration',
        key: 'verticalExaggeration',
        zh: 'verticalExaggeration',
        en: 'Vertical exaggeration',
        default: 1,
        min: 0.5,
        max: 3,
        step: 0.1,
        decimals: 1,
        unit: '×',
        hintZh: 'Scene.verticalExaggeration；1 为真实比例。',
        hintEn: 'Scene.verticalExaggeration; 1 is true scale.',
      }),
      toggle({
        id: 'waterMask',
        key: 'waterMask',
        zh: '水遮罩',
        en: 'Water mask',
        default: true,
        capability: 'waterMask',
        readOnly: true,
        hintZh: '由地形服务提供；当前地形无掩码时只读显示，不伪造水面。',
        hintEn:
          'Provided by the terrain service; read-only when no mask is available.',
      }),
      toggle({
        id: 'waterEffect',
        key: 'waterEffect',
        zh: '水面渲染',
        en: 'Water effect',
        default: true,
        dependsOn: [{ key: 'waterMask', equals: true }],
        hintZh: 'Globe.showWaterEffect；有水域掩码时显示动态波浪。',
        hintEn: 'Globe.showWaterEffect; animated waves where a mask exists.',
      }),
    ],
  },
  {
    id: 'tiles',
    zh: '3D Tiles',
    en: '3D Tiles',
    hintZh: '瓦片 LOD 与剔除策略；无实例时设置会在加载后生效',
    hintEn:
      'Tileset LOD and culling; applies to future instances when none exist',
    rows: [
      slider({
        id: 'tilesetSse',
        key: 'tilesetSse',
        zh: 'tileset.maximumScreenSpaceError',
        en: 'Tileset SSE',
        default: 16,
        min: 0.5,
        max: 32,
        step: 0.5,
        decimals: 1,
        hintZh:
          'Cesium3DTileset.maximumScreenSpaceError；同时应用到场景中全部 tileset。',
        hintEn:
          'Cesium3DTileset.maximumScreenSpaceError; applied to every tileset.',
      }),
      slider({
        id: 'progressiveResolutionHeightFraction',
        key: 'progressiveResolutionHeightFraction',
        zh: 'progressiveResolutionHeightFraction',
        en: 'Progressive fraction',
        default: 0.5,
        min: 0,
        max: 0.5,
        step: 0.05,
        decimals: 2,
        hintZh: '屏幕高度比例内允许先加载低分辨率瓦片；0 关闭。',
        hintEn: 'Height fraction for progressive low-res tiles; 0 off.',
      }),
      toggle({
        id: 'skipLevelOfDetail',
        key: 'skipLevelOfDetail',
        zh: 'skipLevelOfDetail',
        en: 'Skip LOD',
        default: true,
        hintZh:
          '跳过中间层级，加速首屏；关闭时子项 cullWithChildrenBounds 禁用。',
        hintEn:
          'Skip intermediate levels; off disables cullWithChildrenBounds.',
      }),
      toggle({
        id: 'cullWithChildrenBounds',
        key: 'cullWithChildrenBounds',
        zh: 'cullWithChildrenBounds',
        en: 'Cull with children bounds',
        default: true,
        dependsOn: [{ key: 'skipLevelOfDetail', equals: true }],
        hintZh: '用子节点包围盒剔除，减少不可见瓦片绘制。',
        hintEn: 'Culls using child bounds to reduce invisible tile draws.',
      }),
    ],
  },
  {
    id: 'post',
    zh: '后期处理',
    en: 'Post-processing',
    hintZh: 'HBAO、景深、泛光与颜色分级',
    hintEn: 'HBAO, depth of field, bloom and color grading',
    rows: [
      toggle({
        id: 'hbao',
        key: 'hbao',
        zh: 'HBAO',
        en: 'HBAO',
        default: false,
        capability: 'ambientOcclusion',
        hintZh: '官方 PostProcessStageLibrary 环境光遮蔽，需深度纹理。',
        hintEn: 'Official ambient-occlusion stage; needs a depth texture.',
      }),
      toggle({
        id: 'depthOfField',
        key: 'depthOfField',
        zh: '景深',
        en: 'Depth of field',
        default: false,
        capability: 'depthOfField',
        hintZh: '官方景深 stage，对焦距离跟随相机高度。',
        hintEn: 'Official depth-of-field stage; focus follows camera height.',
      }),
      toggle({
        id: 'bloom',
        key: 'bloom',
        zh: '泛光',
        en: 'Bloom',
        default: false,
        hintZh: '官方泛光 stage；启用后会先于其他后处理执行。',
        hintEn: 'Official bloom stage; runs before other post-process stages.',
      }),
      slider({
        id: 'contrast',
        key: 'contrast',
        zh: '对比度',
        en: 'Contrast',
        default: 1,
        min: 0.5,
        max: 2,
        step: 0.01,
        decimals: 2,
        hintZh: '颜色分级 shader uniform，1 为原图。',
        hintEn: 'Color-grading shader uniform; 1 is neutral.',
      }),
      slider({
        id: 'brightness',
        key: 'brightness',
        zh: '亮度',
        en: 'Brightness',
        default: 1,
        min: 0.5,
        max: 2,
        step: 0.01,
        decimals: 2,
        hintZh: '颜色分级 shader uniform，1 为原图。',
        hintEn: 'Color-grading shader uniform; 1 is neutral.',
      }),
      slider({
        id: 'saturation',
        key: 'saturation',
        zh: '饱和度',
        en: 'Saturation',
        default: 1,
        min: 0,
        max: 2,
        step: 0.01,
        decimals: 2,
        hintZh: '0 为灰度，1 为原色，2 为双倍饱和。',
        hintEn: '0 grayscale, 1 neutral, 2 double saturation.',
      }),
      slider({
        id: 'chromaticAberration',
        key: 'chromaticAberration',
        zh: '色差',
        en: 'Chromatic aberration',
        default: 0,
        min: 0,
        max: 3,
        step: 0.1,
        decimals: 1,
        unit: ' px',
        hintZh: 'RGB 通道水平偏移，0 关闭。',
        hintEn: 'Horizontal RGB channel offset; 0 off.',
      }),
      slider({
        id: 'sharpen',
        key: 'sharpen',
        zh: '锐化',
        en: 'Sharpen',
        default: 0,
        min: 0,
        max: 2,
        step: 0.05,
        decimals: 2,
        hintZh: '3×3 邻域锐化强度，0 关闭。',
        hintEn: '3×3 neighborhood sharpening; 0 off.',
      }),
      wheel({
        id: 'toneMappingPost',
        key: 'toneMapping',
        zh: '色调映射',
        en: 'Tone mapping',
        default: 'ACES',
        options: [
          option('REINHARD', 'Reinhard', 'Reinhard'),
          option('MODIFIED_REINHARD', 'Modified Reinhard', 'Modified Reinhard'),
          option('FILMIC', 'Filmic', 'Filmic'),
          option('ACES', 'ACES', 'ACES'),
          option('PBR_NEUTRAL', 'PBR Neutral', 'PBR Neutral'),
        ],
        dependsOn: [{ key: 'hdr', equals: true }],
        hintZh: '与大气组的色调映射联动；仅 HDR 时生效。',
        hintEn: 'Linked to the atmosphere group and only active under HDR.',
      }),
    ],
  },
  {
    id: 'render',
    zh: '渲染基础',
    en: 'Render basics',
    hintZh: '深度、剔除、混合与 WebGL 上下文',
    hintEn: 'Depth, culling, blending and WebGL context',
    rows: [
      toggle({
        id: 'depthTestAgainstTerrain',
        key: 'depthTestAgainstTerrain',
        zh: '深度测试',
        en: 'Depth test',
        default: false,
        hintZh: 'Globe.depthTestAgainstTerrain；让标牌/点与地形深度比较。',
        hintEn:
          'Globe.depthTestAgainstTerrain; labels/points test against terrain.',
      }),
      slider({
        id: 'minimumDisableDepthTestDistance',
        key: 'minimumDisableDepthTestDistance',
        zh: '最小禁用距离',
        en: 'Min disable distance',
        default: 0,
        min: 0,
        max: 10000,
        step: 100,
        unit: ' m',
        hintZh: 'Scene.minimumDisableDepthTestDistance；0 始终深度测试。',
        hintEn: 'Scene.minimumDisableDepthTestDistance; 0 always depth-tests.',
      }),
      toggle({
        id: 'backFaceCulling',
        key: 'backFaceCulling',
        zh: '背面剔除',
        en: 'Back-face culling',
        default: true,
        hintZh: '同时应用到 Globe 与场景中 Cesium3DTileset。',
        hintEn: 'Applied to Globe and all Cesium3DTileset instances.',
      }),
      wheel({
        id: 'blendMode',
        key: 'blendMode',
        zh: '混合模式',
        en: 'Blend mode',
        default: 'opaque_and_translucent',
        options: [
          option(
            'opaque_and_translucent',
            '不透明+透明',
            'Opaque + translucent',
          ),
          option('opaque', '仅不透明', 'Opaque only'),
          option('translucent', '仅透明', 'Translucent only'),
        ],
        hintZh: '标牌/点集合的 BlendOption；按不透明或透明可省一半绘制。',
        hintEn:
          'BlendOption for label/billboard/point collections; saves draws.',
      }),
      toggle({
        id: 'premultipliedAlpha',
        key: 'premultipliedAlpha',
        zh: 'Alpha 预乘',
        en: 'Premultiplied alpha',
        default: true,
        restart: true,
        hintZh: 'WebGL context 参数，需刷新后生效。',
        hintEn: 'WebGL context attribute; reload to apply.',
      }),
      toggle({
        id: 'contextAntialias',
        key: 'contextAntialias',
        zh: 'WebGL 原生抗锯齿',
        en: 'Context antialias',
        default: false,
        restart: true,
        hintZh: 'canvas.getContext antialias；与 MSAA/FXAA 独立，需刷新。',
        hintEn: 'canvas.getContext antialias; separate from MSAA/FXAA, reload.',
      }),
      toggle({
        id: 'contextAlpha',
        key: 'contextAlpha',
        zh: 'WebGL Alpha 通道',
        en: 'Context alpha',
        default: false,
        restart: true,
        hintZh: 'canvas.getContext alpha；需要与页面合成时开启，需刷新。',
        hintEn: 'canvas.getContext alpha; enable for page compositing, reload.',
      }),
      wheel({
        id: 'webglPowerPreference',
        key: 'webglPowerPreference',
        zh: 'WebGL GPU 偏好',
        en: 'GPU preference',
        default: 'high-performance',
        options: [
          option('high-performance', '高性能', 'High performance'),
          option('default', '默认', 'Default'),
          option('low-power', '低功耗', 'Low power'),
        ],
        restart: true,
        hintZh: 'canvas.getContext powerPreference，需刷新后生效。',
        hintEn: 'canvas.getContext powerPreference; reload to apply.',
      }),
      info({
        id: 'webglContext',
        key: 'webglContext',
        zh: 'WebGL 上下文参数',
        en: 'WebGL context attributes',
        capability: 'webgl',
        hintZh: '官方 getContextAttributes 复读；修改上方上下文项后刷新。',
        hintEn:
          'Official getContextAttributes readout; reload after editing above.',
      }),
    ],
  },
  {
    id: 'scene',
    zh: '场景与渲染策略',
    en: 'Scene & render strategy',
    hintZh: 'SceneMode、按需渲染、2D 滚动与旋转',
    hintEn: 'Scene mode, explicit rendering, 2D scroll and rotation',
    rows: [
      wheel({
        id: 'sceneMode',
        key: 'sceneMode',
        zh: 'SceneMode',
        en: 'Scene mode',
        default: '3d',
        options: [
          option('3d', '3D', '3D'),
          option('2d', '2D', '2D'),
          option('columbus', 'Columbus', 'Columbus'),
        ],
        hintZh: '通过官方 morphTo3D/2D/ColumbusView 即时切换。',
        hintEn: 'Instant switch via official morphTo3D/2D/ColumbusView.',
      }),
      // G-3：scene.requestRenderMode 的唯一所有者是 renderGovernor（见
      // src/renderGovernor.js 与 apply.js 的 setIdleModeEnabled）。本开关只是
      // "允许空闲模式"的授权位：关闭时 governor 保持连续渲染；开启后 governor
      // 仅在无任何动画 hold 时才进入按需渲染，实时航班动画期间自动连续渲染，
      // 不存在"停帧需手动关闭"的逃生门。
      toggle({
        id: 'requestRenderMode',
        key: 'requestRenderMode',
        zh: 'requestRenderMode',
        en: 'On-demand render',
        default: false,
        hintZh:
          '允许空闲时按需渲染省电；渲染模式由 renderGovernor 统一管理，动画期间自动保持连续渲染。',
        hintEn:
          'Allow idle on-demand rendering to save power; the render governor keeps rendering continuous while anything animates.',
      }),
      wheel({
        id: 'mapMode2D',
        key: 'mapMode2D',
        zh: '2D 无限滚动',
        en: '2D map mode',
        default: 'infinite',
        options: [
          option('infinite', '无限滚动', 'Infinite scroll'),
          option('rotate', '旋转', 'Rotate'),
        ],
        restart: true,
        hintZh: 'Scene.mapMode2D 为只读，只能在构造 Viewer 时指定；需刷新。',
        hintEn: 'Scene.mapMode2D is construction-only; reload to apply.',
      }),
      toggle({
        id: 'cameraRotation',
        key: 'cameraRotation',
        zh: '相机旋转',
        en: 'Camera rotation',
        default: true,
        hintZh: 'screenSpaceCameraController.enableRotate。',
        hintEn: 'screenSpaceCameraController.enableRotate.',
      }),
    ],
  },
  {
    id: 'lines',
    zh: '线条、标牌与点云',
    en: 'Lines, labels & point clouds',
    hintZh: '线宽、标牌缩放与点云 EDL',
    hintEn: 'Line width, label scale and point-cloud EDL',
    rows: [
      slider({
        id: 'polylineWidthScale',
        key: 'polylineWidthScale',
        zh: '线宽倍率',
        en: 'Line width scale',
        default: 1,
        min: 0.5,
        max: 3,
        step: 0.1,
        decimals: 1,
        unit: '×',
        hintZh: '对场景内 PolylineCollection 的线宽做倍数调整。',
        hintEn:
          'Multiplies widths of PolylineCollection instances in the scene.',
      }),
      slider({
        id: 'labelScale',
        key: 'labelScale',
        zh: '标牌缩放',
        en: 'Label scale',
        default: 1,
        min: 0.5,
        max: 2,
        step: 0.05,
        decimals: 2,
        unit: '×',
        hintZh: '对场景内 LabelCollection 的标牌缩放做倍数调整。',
        hintEn: 'Multiplies scale of LabelCollection labels in the scene.',
      }),
      toggle({
        id: 'pointCloudAttenuation',
        key: 'pointCloudAttenuation',
        zh: '点云衰减',
        en: 'Point attenuation',
        default: true,
        hintZh: 'Cesium3DTileset.pointCloudShading.attenuation，近大远小。',
        hintEn: 'Cesium3DTileset.pointCloudShading.attenuation.',
      }),
      toggle({
        id: 'pointCloudEdl',
        key: 'pointCloudEdl',
        zh: '点云 EDL',
        en: 'Point-cloud EDL',
        default: false,
        dependsOn: [{ key: 'pointCloudAttenuation', equals: true }],
        hintZh: 'Eye Dome Lighting 轮廓增强，需点云 shading。',
        hintEn: 'Eye Dome Lighting; requires point-cloud shading.',
      }),
      slider({
        id: 'pointCloudEdlStrength',
        key: 'pointCloudEdlStrength',
        zh: 'EDL 强度',
        en: 'EDL strength',
        default: 1,
        min: 0.5,
        max: 2,
        step: 0.1,
        decimals: 1,
        dependsOn: [{ key: 'pointCloudEdl', equals: true }],
        hintZh: 'eyeDomeLightingStrength。',
        hintEn: 'eyeDomeLightingStrength.',
      }),
      slider({
        id: 'pointCloudEdlRadius',
        key: 'pointCloudEdlRadius',
        zh: 'EDL 半径',
        en: 'EDL radius',
        default: 2,
        min: 1,
        max: 4,
        step: 0.5,
        decimals: 1,
        dependsOn: [{ key: 'pointCloudEdl', equals: true }],
        hintZh: 'eyeDomeLightingRadius。',
        hintEn: 'eyeDomeLightingRadius.',
      }),
    ],
  },
  {
    id: 'ocean',
    zh: '海面与特效',
    en: 'Ocean & effects',
    hintZh: '海面法线、太阳泛光、镜头光晕与星空',
    hintEn: 'Ocean normals, sun bloom, lens flare and sky box',
    rows: [
      toggle({
        id: 'oceanNormalMap',
        key: 'oceanNormalMap',
        zh: '海面法线',
        en: 'Ocean normal map',
        default: true,
        hintZh: 'Globe.oceanNormalMapUrl；关闭后水面不显示法线波纹。',
        hintEn: 'Globe.oceanNormalMapUrl; off removes wave normals.',
      }),
      toggle({
        id: 'sunBloom',
        key: 'sunBloom',
        zh: '太阳泛光',
        en: 'Sun bloom',
        default: false,
        hintZh: 'Scene.sunBloom，太阳边缘辉光。',
        hintEn: 'Scene.sunBloom; glow around the sun.',
      }),
      toggle({
        id: 'lensFlare',
        key: 'lensFlare',
        zh: '镜头光晕',
        en: 'Lens flare',
        default: false,
        hintZh: '官方 createLensFlareStage；启用才创建后处理 stage。',
        hintEn: 'Official createLensFlareStage; created only when enabled.',
      }),
      toggle({
        id: 'skyBox',
        key: 'skyBox',
        zh: '星空背景',
        en: 'Sky box',
        default: true,
        hintZh: 'Scene.skyBox.show；关闭后背景为纯色。',
        hintEn: 'Scene.skyBox.show; off shows the background color.',
      }),
    ],
  },
];

export const QUALITY_ROW_BY_ID = new Map();
export const QUALITY_ROW_BY_KEY = new Map();
for (const section of QUALITY_SECTIONS) {
  for (const row of section.rows) {
    QUALITY_ROW_BY_ID.set(row.id, { ...row, section });
    if (!QUALITY_ROW_BY_KEY.has(row.key)) {
      QUALITY_ROW_BY_KEY.set(row.key, { ...row, section });
    }
  }
}

export const QUALITY_SETTING_ROWS = [...QUALITY_ROW_BY_ID.values()].filter(
  (row) => row.type !== 'info',
);

export function resolveDefault(row, profile = {}) {
  return typeof row.default === 'function' ? row.default(profile) : row.default;
}

export function qualityDefaults(profile = {}) {
  const state = {};
  for (const row of QUALITY_SECTION_ROWS()) {
    if (row.type === 'info') continue;
    state[row.key] = resolveDefault(row, profile);
  }
  return state;
}

function QUALITY_SECTION_ROWS() {
  return QUALITY_SECTIONS.flatMap((section) => section.rows);
}

export function msaaSamplesForAntiAliasing(value) {
  if (value === 'msaa2') return 2;
  if (value === 'msaa4' || value === 'msaa4fxaa') return 4;
  return 1;
}

export function normalizeQualitySettings(input, profile = {}) {
  const state = qualityDefaults(profile);
  if (!input || typeof input !== 'object') return state;
  for (const row of QUALITY_SETTING_ROWS) {
    if (!Object.hasOwn(input, row.key)) continue;
    const raw = input[row.key];
    if (row.type === 'switch') {
      if (typeof raw === 'boolean') state[row.key] = raw;
      continue;
    }
    if (row.type === 'slider') {
      const number = Number(raw);
      if (!Number.isFinite(number)) continue;
      const min = Number(row.min);
      const max = Number(row.max);
      const step = Number(row.step) || 0.01;
      const snapped = Math.round((number - min) / step) * step + min;
      state[row.key] = Number(Math.min(max, Math.max(min, snapped)).toFixed(6));
      continue;
    }
    if (row.type === 'wheel') {
      const optionValue = (row.options || []).find(
        (candidate) => String(candidate.value) === String(raw),
      );
      if (optionValue) state[row.key] = optionValue.value;
    }
  }
  return state;
}

export function rowEnabled(row, state) {
  if (!row?.dependsOn?.length) return true;
  return row.dependsOn.every((dependency) => {
    if (!Object.hasOwn(state, dependency.key)) return false;
    return state[dependency.key] === dependency.equals;
  });
}

function optionLabel(row, value, locale) {
  const found = (row.options || []).find(
    (candidate) => String(candidate.value) === String(value),
  );
  return found ? (locale === 'zh' ? found.zh : found.en) : String(value ?? '');
}

export function formatValue(row, value, locale = 'zh') {
  if (!row) return String(value ?? '');
  if (row.type === 'switch') {
    return value
      ? locale === 'zh'
        ? '开启'
        : 'On'
      : locale === 'zh'
        ? '关闭'
        : 'Off';
  }
  if (row.type === 'wheel') return optionLabel(row, value, locale);
  if (row.type === 'info') return String(value ?? '—');
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '—');
  const decimals = Number.isInteger(row.decimals) ? row.decimals : 0;
  const text = number.toFixed(decimals);
  return `${text}${row.unit || ''}`;
}

export function formatRange(row, locale = 'zh') {
  if (row.type === 'switch') return locale === 'zh' ? '开 / 关' : 'On / Off';
  if (row.type === 'wheel') {
    return row.options
      .map((candidate) => (locale === 'zh' ? candidate.zh : candidate.en))
      .join(' / ');
  }
  if (row.type === 'slider') {
    return `${row.min}–${row.max}${row.unit || ''}`;
  }
  return locale === 'zh' ? '只读能力探测' : 'Read-only capability probe';
}

export function formatDefault(row, profile, locale = 'zh') {
  return formatValue(row, resolveDefault(row, profile), locale);
}

export function dependencyLabel(row, locale = 'zh') {
  if (!row.dependsOn?.length) return '';
  return row.dependsOn
    .map((dependency) => {
      const parent = QUALITY_ROW_BY_KEY.get(dependency.key);
      const name = parent
        ? locale === 'zh'
          ? parent.zh
          : parent.en
        : dependency.key;
      return `${name} = ${
        dependency.equals
          ? locale === 'zh'
            ? '开启'
            : 'On'
          : locale === 'zh'
            ? '关闭'
            : 'Off'
      }`;
    })
    .join('，');
}

export function qualitySummary(state, profile, locale = 'zh') {
  const rows = {
    antiAliasing: QUALITY_ROW_BY_KEY.get('antiAliasing'),
    hdr: QUALITY_ROW_BY_KEY.get('hdr'),
    shadowsEnabled: QUALITY_ROW_BY_KEY.get('shadowsEnabled'),
    globeSse: QUALITY_ROW_BY_KEY.get('globeSse'),
    toneMapping: QUALITY_ROW_BY_KEY.get('toneMapping'),
  };
  const aa = formatValue(rows.antiAliasing, state.antiAliasing, locale);
  const hdr = formatValue(rows.hdr, state.hdr, locale);
  const shadows = formatValue(
    rows.shadowsEnabled,
    state.shadowsEnabled,
    locale,
  );
  const sse = formatValue(rows.globeSse, state.globeSse, locale);
  const tone = state.hdr
    ? formatValue(rows.toneMapping, state.toneMapping, locale)
    : locale === 'zh'
      ? '关闭'
      : 'Off';
  return locale === 'zh'
    ? `${aa} · HDR ${hdr} · 阴影 ${shadows} · SSE ${sse} · 色调 ${tone}`
    : `${aa} · HDR ${hdr} · Shadows ${shadows} · SSE ${sse} · Tone ${tone}`;
}

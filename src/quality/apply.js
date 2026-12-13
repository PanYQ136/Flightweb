/**
 * 把画质 schema 应用到 Cesium Viewer/Scene。只使用 Cesium 1.138 的公开
 * API；构造期属性（WebGL context、mapMode2D）不在运行时伪造热改，标记
 * 为“刷新后生效”，并由 UI 提供刷新入口。
 */
import * as Cesium from 'cesium';
import { setIdleModeEnabled } from '../renderGovernor.js';
import {
  normalizeQualitySettings,
  qualityDefaults,
  QUALITY_SETTING_ROWS,
  QUALITY_ROW_BY_KEY,
} from './schema.js';
import {
  isQualityCustomized,
  loadQualitySettings,
  saveQualitySettings,
} from './store.js';
import { createSunClock } from './sunClock.js';
import { dynamicShadowDistance, shadowPolicy } from './sunMath.js';

const COLOR_GRADE_SHADER = `
uniform sampler2D colorTexture;
in vec2 v_textureCoordinates;
uniform float uBrightness;
uniform float uContrast;
uniform float uSaturation;
uniform float uAberration;
uniform float uSharpen;
out vec4 out_FragColor;

vec3 sampleAt(vec2 uv) {
  return texture(colorTexture, uv).rgb;
}

void main() {
  vec2 uv = v_textureCoordinates;
  vec3 color = sampleAt(uv);
  if (uAberration > 0.0001) {
    float px = uAberration * 0.0015;
    vec3 shifted;
    shifted.r = texture(colorTexture, uv + vec2(px, 0.0)).r;
    shifted.g = color.g;
    shifted.b = texture(colorTexture, uv - vec2(px, 0.0)).b;
    color = shifted;
  }
  if (uSharpen > 0.0001) {
    vec2 texel = 1.0 / czm_viewport.zw;
    vec3 blur =
      (sampleAt(uv + vec2(texel.x, 0.0)) +
       sampleAt(uv - vec2(texel.x, 0.0)) +
       sampleAt(uv + vec2(0.0, texel.y)) +
       sampleAt(uv - vec2(0.0, texel.y))) * 0.25;
    color += (color - blur) * uSharpen;
  }
  color *= uBrightness;
  color = (color - 0.5) * uContrast + 0.5;
  float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
  color = mix(vec3(luma), color, uSaturation);
  out_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

const RESTART_KEYS = new Set([
  'anisotropicFiltering',
  'premultipliedAlpha',
  'contextAntialias',
  'contextAlpha',
  'webglPowerPreference',
  'mapMode2D',
]);

function eachPrimitive(root, visit) {
  if (!root) return;
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    visit(node);
    if (typeof node.length === 'number' && typeof node.get === 'function') {
      for (let i = 0; i < node.length; i += 1) {
        const child = node.get(i);
        if (child) stack.push(child);
      }
    }
  }
}

function eachTileset(viewer, visit) {
  eachPrimitive(viewer?.scene?.primitives, (node) => {
    if (node instanceof Cesium.Cesium3DTileset) visit(node);
  });
}

function countTilesets(viewer) {
  let count = 0;
  eachTileset(viewer, () => {
    count += 1;
  });
  return count;
}

function textureFilter(value) {
  return value === 'nearest'
    ? Cesium.TextureMinificationFilter.NEAREST
    : Cesium.TextureMinificationFilter.LINEAR;
}

function applyImageryFilters(viewer, state) {
  const layers = viewer?.scene?.globe?.imageryLayers;
  if (!layers) return;
  const min = textureFilter(state.textureMinFilter);
  const mag =
    state.textureMagFilter === 'nearest'
      ? Cesium.TextureMagnificationFilter.NEAREST
      : Cesium.TextureMagnificationFilter.LINEAR;
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers.get(i);
    if (!layer) continue;
    layer.minificationFilter = min;
    layer.magnificationFilter = mag;
  }
}

function applyShadows(viewer, state) {
  const scene = viewer.scene;
  const info = viewer.__sunInfo;
  const policy = info
    ? shadowPolicy({
        shadowsEnabled: Boolean(state.shadowsEnabled),
        terrainLighting: Boolean(state.terrainLighting),
        sunElevationDeg: info.sunElevationDeg,
        cameraHeightMeters: info.cameraHeightMeters,
      })
    : { enabled: Boolean(state.shadowsEnabled) };
  const effective = Boolean(policy.enabled);
  viewer.shadows = effective;
  if (scene.globe) {
    scene.globe.shadows = effective
      ? Cesium.ShadowMode.ENABLED
      : Cesium.ShadowMode.DISABLED;
  }
  if (viewer.shadowMap) {
    viewer.shadowMap.size = Number(state.shadowMapSize);
    viewer.shadowMap.softShadows = Boolean(state.softShadows);
    viewer.shadowMap.maximumDistance = info
      ? dynamicShadowDistance(
          state.shadowMaximumDistance,
          info.cameraHeightMeters,
        )
      : Number(state.shadowMaximumDistance);
    viewer.shadowMap.darkness = Number(state.shadowDarkness);
    // Official shadow-map sub-pixel correction; reduces acne on long
    // low-sun shadows without moving the visible aircraft geometry.
    viewer.shadowMap.normalOffset = true;
  }
}

function applySunTime(viewer, state) {
  if (state.sunTimeMode === 'auto') {
    if (viewer.__sunClock) {
      viewer.__sunClock.syncNow();
    } else {
      viewer.clock.currentTime = Cesium.JulianDate.fromDate(new Date());
      viewer.clock.shouldAnimate = false;
    }
    return;
  }

  const hour = Number(state.sunTime);
  if (!Number.isFinite(hour)) return;
  const now = new Date();
  const date = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    Math.floor(hour),
    Math.round((hour % 1) * 60),
    0,
    0,
  );
  viewer.clock.shouldAnimate = false;
  viewer.clock.currentTime = Cesium.JulianDate.fromDate(date);
  viewer.__sunClock?.refresh();
  if (!viewer.__sunClock) applyShadows(viewer, state);
}

function applyTilesetSetting(viewer, key, value) {
  eachTileset(viewer, (tileset) => {
    if (key === 'tilesetSse') tileset.maximumScreenSpaceError = value;
    else if (key === 'progressiveResolutionHeightFraction') {
      tileset.progressiveResolutionHeightFraction = value;
    } else if (key === 'skipLevelOfDetail') {
      tileset.skipLevelOfDetail = Boolean(value);
    } else if (key === 'cullWithChildrenBounds') {
      tileset.cullWithChildrenBounds = Boolean(value);
    } else if (key === 'backFaceCulling') {
      tileset.backFaceCulling = Boolean(value);
    }
  });
}

function applyPointCloud(viewer, state) {
  eachTileset(viewer, (tileset) => {
    if (!tileset.pointCloudShading) {
      tileset.pointCloudShading = new Cesium.PointCloudShading();
    }
    const shading = tileset.pointCloudShading;
    shading.attenuation = Boolean(state.pointCloudAttenuation);
    shading.eyeDomeLighting = Boolean(state.pointCloudEdl);
    shading.eyeDomeLightingStrength = Number(state.pointCloudEdlStrength);
    shading.eyeDomeLightingRadius = Number(state.pointCloudEdlRadius);
  });
}

function applyCollectionBlend(viewer, state) {
  const mode =
    state.blendMode === 'opaque'
      ? Cesium.BlendOption.OPAQUE
      : state.blendMode === 'translucent'
        ? Cesium.BlendOption.TRANSLUCENT
        : Cesium.BlendOption.OPAQUE_AND_TRANSLUCENT;
  eachPrimitive(viewer?.scene?.primitives, (node) => {
    if (
      node instanceof Cesium.BillboardCollection ||
      node instanceof Cesium.LabelCollection ||
      node instanceof Cesium.PointPrimitiveCollection
    ) {
      node.blendOption = mode;
    }
  });
}

function applyPolylineScale(viewer, state, originals) {
  const scale = Number(state.polylineWidthScale);
  if (!Number.isFinite(scale)) return;
  eachPrimitive(viewer?.scene?.primitives, (node) => {
    if (!(node instanceof Cesium.PolylineCollection)) return;
    for (let i = 0; i < node.length; i += 1) {
      const polyline = node.get(i);
      if (!polyline || !Number.isFinite(Number(polyline.width))) continue;
      if (!originals.has(polyline))
        originals.set(polyline, Number(polyline.width));
      polyline.width = originals.get(polyline) * scale;
    }
  });
}

function applyLabelScale(viewer, state, originals) {
  const scale = Number(state.labelScale);
  if (!Number.isFinite(scale)) return;
  eachPrimitive(viewer?.scene?.primitives, (node) => {
    if (!(node instanceof Cesium.LabelCollection)) return;
    for (let i = 0; i < node.length; i += 1) {
      const label = node.get(i);
      if (!label || !Number.isFinite(Number(label.scale))) continue;
      if (!originals.has(label)) originals.set(label, Number(label.scale));
      label.scale = originals.get(label) * scale;
    }
  });
}

function createColorGradeStage(viewer, stages, state) {
  if (!stages.color) {
    stages.color = new Cesium.PostProcessStage({
      name: 'gev-quality-color-grade',
      fragmentShader: COLOR_GRADE_SHADER,
      uniforms: {
        uBrightness: 1,
        uContrast: 1,
        uSaturation: 1,
        uAberration: 0,
        uSharpen: 0,
      },
    });
    viewer.scene.postProcessStages.add(stages.color);
  }
  const uniforms = stages.color.uniforms;
  uniforms.uBrightness = Number(state.brightness);
  uniforms.uContrast = Number(state.contrast);
  uniforms.uSaturation = Number(state.saturation);
  uniforms.uAberration = Number(state.chromaticAberration);
  uniforms.uSharpen = Number(state.sharpen);
  const neutral =
    Number(state.brightness) === 1 &&
    Number(state.contrast) === 1 &&
    Number(state.saturation) === 1 &&
    Number(state.chromaticAberration) === 0 &&
    Number(state.sharpen) === 0;
  stages.color.enabled = !neutral;
}

function createDepthOfFieldStage(viewer, stages) {
  if (!stages.dof) {
    stages.dof = Cesium.PostProcessStageLibrary.createDepthOfFieldStage();
    // PostProcessStage.name is read-only in Cesium; the library stage already
    // carries its own name, so do not assign it here.
    stages.dof.uniforms.focalDistance = () =>
      Math.max(1, Number(viewer.camera.positionCartographic.height) || 1);
    viewer.scene.postProcessStages.add(stages.dof);
  }
}

function createLensFlareStage(viewer, stages) {
  if (!stages.lensFlare) {
    stages.lensFlare = Cesium.PostProcessStageLibrary.createLensFlareStage();
    // Same read-only name rule as the depth-of-field stage above.
    viewer.scene.postProcessStages.add(stages.lensFlare);
  }
}

function applyPostProcess(viewer, state, stages, capabilities) {
  const post = viewer.scene.postProcessStages;
  post.ambientOcclusion.enabled =
    Boolean(state.hbao) && capabilities.ambientOcclusion;
  if (state.depthOfField && capabilities.depthOfField) {
    createDepthOfFieldStage(viewer, stages);
    stages.dof.enabled = true;
  } else if (stages.dof) {
    stages.dof.enabled = false;
  }
  post.bloom.enabled = Boolean(state.bloom);
  createColorGradeStage(viewer, stages, state);
  post.tonemapper =
    Cesium.Tonemapper[state.toneMapping] || Cesium.Tonemapper.ACES;
  if (state.lensFlare) {
    createLensFlareStage(viewer, stages);
    stages.lensFlare.enabled = true;
  } else if (stages.lensFlare) {
    stages.lensFlare.enabled = false;
  }
}

function applyRenderBasics(viewer, state, originals) {
  const scene = viewer.scene;
  scene.globe.depthTestAgainstTerrain = Boolean(state.depthTestAgainstTerrain);
  scene.minimumDisableDepthTestDistance = Number(
    state.minimumDisableDepthTestDistance,
  );
  scene.globe.backFaceCulling = Boolean(state.backFaceCulling);
  applyTilesetSetting(viewer, 'backFaceCulling', state.backFaceCulling);
  applyCollectionBlend(viewer, state);
  applyPolylineScale(viewer, state, originals.polyline);
  applyLabelScale(viewer, state, originals.label);
}

function applyScene(viewer, state) {
  const scene = viewer.scene;
  if (state.sceneMode === '2d' && scene.mode !== Cesium.SceneMode.SCENE2D) {
    scene.morphTo2D(0);
  } else if (
    state.sceneMode === 'columbus' &&
    scene.mode !== Cesium.SceneMode.COLUMBUS_VIEW
  ) {
    scene.morphToColumbusView(0);
  } else if (
    state.sceneMode === '3d' &&
    scene.mode !== Cesium.SceneMode.SCENE3D
  ) {
    scene.morphTo3D(0);
  }
  // The render governor owns scene.requestRenderMode: this switch only says
  // whether on-demand rendering is allowed. While it is off the scene renders
  // continuously (today's behaviour); while it is on, the governor still keeps
  // the scene continuous for as long as something is animating.
  setIdleModeEnabled(Boolean(state.requestRenderMode));
  scene.screenSpaceCameraController.enableRotate = Boolean(
    state.cameraRotation,
  );
}

function applyAtmosphere(viewer, state) {
  const scene = viewer.scene;
  scene.highDynamicRange = Boolean(state.hdr);
  if (scene.skyAtmosphere)
    scene.skyAtmosphere.show = Boolean(state.skyAtmosphere);
  scene.fog.enabled = Boolean(state.fog);
  scene.fog.density = Number(state.fogDensity);
  scene.gamma = Number(state.gamma);
  if (scene.skyAtmosphere) {
    scene.skyAtmosphere.atmosphereMieAnisotropy = Number(
      state.atmosphereMieAnisotropy,
    );
  }
  if (scene.globe) {
    scene.globe.atmosphereMieAnisotropy = Number(state.atmosphereMieAnisotropy);
  }
  scene.postProcessStages.tonemapper =
    Cesium.Tonemapper[state.toneMapping] || Cesium.Tonemapper.ACES;
  scene.sunBloom = Boolean(state.sunBloom);
  if (scene.skyBox) scene.skyBox.show = Boolean(state.skyBox);
  if (scene.globe) {
    scene.globe.oceanNormalMapUrl = state.oceanNormalMap
      ? Cesium.buildModuleUrl('Assets/Textures/waterNormals.jpg')
      : undefined;
  }
}

function applyOne(viewer, state, key, value, stages, capabilities, originals) {
  switch (key) {
    case 'antiAliasing': {
      const post = viewer.scene.postProcessStages;
      if (post?.fxaa) {
        post.fxaa.enabled = value === 'fxaa' || value === 'msaa4fxaa';
      }
      viewer.scene.msaaSamples = viewer.scene.msaaSupported
        ? value === 'msaa2'
          ? 2
          : value === 'msaa4' || value === 'msaa4fxaa'
            ? 4
            : 1
        : 1;
      break;
    }
    case 'tileCacheSize':
      viewer.scene.globe.tileCacheSize = Number(value);
      break;
    case 'resolutionScale':
      viewer.resolutionScale = Number(value);
      break;
    case 'targetFrameRate':
      viewer.targetFrameRate = Number(value);
      break;
    case 'shadowsEnabled':
    case 'shadowMapSize':
    case 'softShadows':
    case 'shadowMaximumDistance':
    case 'shadowDarkness':
      applyShadows(viewer, state);
      break;
    case 'terrainLighting':
      viewer.scene.globe.enableLighting = Boolean(value);
      applyShadows(viewer, state);
      break;
    case 'vertexShadowDarkness':
      viewer.scene.globe.vertexShadowDarkness = Number(value);
      break;
    case 'sunLighting':
      viewer.scene.globe.dynamicAtmosphereLighting = Boolean(value);
      viewer.scene.globe.dynamicAtmosphereLightingFromSun = Boolean(value);
      break;
    case 'sunTimeMode':
      viewer.__sunClock?.setMode(state.sunTimeMode);
      applySunTime(viewer, state);
      break;
    case 'sunTime':
      applySunTime(viewer, state);
      break;
    case 'textureMinFilter':
    case 'textureMagFilter':
      applyImageryFilters(viewer, state);
      break;
    case 'hdr':
    case 'skyAtmosphere':
    case 'fog':
    case 'fogDensity':
    case 'atmosphereMieAnisotropy':
    case 'gamma':
    case 'toneMapping':
    case 'sunBloom':
    case 'skyBox':
    case 'oceanNormalMap':
      applyAtmosphere(viewer, state);
      break;
    case 'globeSse':
      viewer.scene.globe.maximumScreenSpaceError = Number(value);
      break;
    case 'verticalExaggeration':
      viewer.scene.verticalExaggeration = Number(value);
      break;
    case 'waterEffect':
      viewer.scene.globe.showWaterEffect = Boolean(value);
      break;
    case 'tilesetSse':
    case 'progressiveResolutionHeightFraction':
    case 'skipLevelOfDetail':
    case 'cullWithChildrenBounds':
      applyTilesetSetting(viewer, key, value);
      break;
    case 'hbao':
    case 'depthOfField':
    case 'bloom':
    case 'contrast':
    case 'brightness':
    case 'saturation':
    case 'chromaticAberration':
    case 'sharpen':
      applyPostProcess(viewer, state, stages, capabilities);
      break;
    case 'depthTestAgainstTerrain':
    case 'minimumDisableDepthTestDistance':
    case 'backFaceCulling':
    case 'blendMode':
    case 'polylineWidthScale':
    case 'labelScale':
      applyRenderBasics(viewer, state, originals);
      break;
    case 'sceneMode':
      applyScene(viewer, state);
      break;
    case 'requestRenderMode':
      // Route through the governor rather than writing the scene flag here:
      // the governor is its single owner, and it keeps the scene continuous
      // while an animator holds it.
      setIdleModeEnabled(Boolean(value));
      break;
    case 'cameraRotation':
      viewer.scene.screenSpaceCameraController.enableRotate = Boolean(value);
      break;
    case 'pointCloudAttenuation':
    case 'pointCloudEdl':
    case 'pointCloudEdlStrength':
    case 'pointCloudEdlRadius':
      applyPointCloud(viewer, state);
      break;
    case 'lensFlare':
      if (value) {
        createLensFlareStage(viewer, stages);
        stages.lensFlare.enabled = true;
      } else if (stages.lensFlare) {
        stages.lensFlare.enabled = false;
      }
      break;
    case 'waterMask':
    case 'anisotropicFiltering':
    case 'premultipliedAlpha':
    case 'contextAntialias':
    case 'contextAlpha':
    case 'webglPowerPreference':
    case 'mapMode2D':
    case 'textureCompression':
      // waterMask 由地形服务提供；其余为构造期参数，由 refresh 提示生效。
      break;
    default:
      break;
  }
  if (RESTART_KEYS.has(key)) return true;
  return false;
}

function detectCapabilities(viewer) {
  const scene = viewer?.scene;
  const globe = scene?.globe;
  const context = scene?.context;
  const gl = context?._gl || viewer?.canvas?.getContext?.('webgl2');
  const attrs = gl?.getContextAttributes?.() || {};
  const compressed = ['s3tc', 'etc1', 'pvrtc', 'astc'].filter((format) => {
    try {
      return scene?.getCompressedTextureFormatSupported?.(format) === true;
    } catch {
      return false;
    }
  });
  return {
    get msaa() {
      return Boolean(scene?.msaaSupported);
    },
    get hdr() {
      return Boolean(scene?.highDynamicRangeSupported);
    },
    get ambientOcclusion() {
      try {
        return Cesium.PostProcessStageLibrary.isAmbientOcclusionSupported(
          scene,
        );
      } catch {
        return false;
      }
    },
    get depthOfField() {
      try {
        return Cesium.PostProcessStageLibrary.isDepthOfFieldSupported(scene);
      } catch {
        return false;
      }
    },
    get waterMask() {
      return Boolean(globe?.terrainProvider?.hasWaterMask);
    },
    get compressedTextures() {
      return compressed;
    },
    get tilesetCount() {
      return countTilesets(viewer);
    },
    get webgl() {
      return {
        version: gl ? gl.getParameter(gl.VERSION) : 'unknown',
        renderer: gl ? gl.getParameter(gl.RENDERER) : 'unknown',
        attributes: attrs,
      };
    },
  };
}

export function createQualityController(
  viewer,
  { profile = {}, settings, storage } = {},
) {
  const initialStorage = storage;
  const loaded =
    settings || loadQualitySettings({ profile, storage: initialStorage });
  const state = normalizeQualitySettings(loaded, profile);
  const capabilities = detectCapabilities(viewer);
  const listeners = new Set();
  const stages = { color: null, dof: null, lensFlare: null };
  const originals = { polyline: new WeakMap(), label: new WeakMap() };
  let customized = isQualityCustomized({ storage: initialStorage, profile });
  let restartRequired = false;
  let saveTimer = null;
  let disposed = false;

  const emit = (key) => {
    for (const listener of listeners) {
      try {
        listener({ state, key, restartRequired });
      } catch (error) {
        console.error('[quality] listener failed', error);
      }
    }
  };

  /**
   * #3 修复：FPS 自动降档此前只能动 globe SSE，而 rtx3060 画质档把
   * 4×MSAA 与 devicePixelRatio 全分辨率写死在构造期，降档碰不到它们 ——
   * 于是降到最低档仍只有 ~35 fps。现在自动档同时管这三项。
   *
   * 两条硬约束：
   *  1. 自动写入的值不得把设置标成用户自定义（否则 __qualityManaged 变 true，
   *     自动调优会被自己永久关掉）。
   *  2. 自动写入的值不得进入 localStorage —— 否则下次启动会把它当作用户
   *     显式选择读回来，画质被粘死在降级状态。`autoApplied` 记录这些键，
   *     持久化时剔除，让默认值按 profile 重新计算。
   */
  const AUTO_TIER_KEYS = ['globeSse', 'antiAliasing', 'resolutionScale'];
  const AUTO_TIER_VALUES = {
    high: null, // null = 回到 profile 默认
    medium: { globeSse: 2, antiAliasing: 'fxaa', resolutionScale: 1 },
    low: { globeSse: 4, antiAliasing: 'fxaa', resolutionScale: 0.75 },
  };
  const autoApplied = new Map();

  const settingsForPersistence = () => {
    const out = {};
    for (const row of QUALITY_SETTING_ROWS) {
      if (row.type === 'info') continue;
      const v = state[row.key];
      // 只要当前值仍等于自动档写入的值就不落盘 —— 与 customized 无关。
      // 加 `&& !customized` 是个真实缺陷：用户改任意一个无关开关（实测
      // labelScale）就会把 SSE/MSAA/分辨率的低值一并烙成他的偏好，并同时
      // 置 managed=true，从此永久关掉自动调优。用户若显式 set() 某个键，
      // set() 会先把它从 autoApplied 摘掉，因此仍然正常落盘。
      if (autoApplied.has(row.key) && Object.is(v, autoApplied.get(row.key)))
        continue;
      out[row.key] = v;
    }
    return out;
  };

  const applyAutoTier = (tier) => {
    // 用户已在画质页显式接管 → 自动档完全让路。
    if (viewer.__qualityManaged) return state;
    const table = AUTO_TIER_VALUES[tier];
    const source = table || qualityDefaults(profile);
    let needsRestart = false;
    for (const key of AUTO_TIER_KEYS) {
      const wanted = source[key];
      if (wanted === undefined) continue;
      const normalized = normalizeQualitySettings(
        { ...state, [key]: wanted },
        profile,
      )[key];
      if (Object.is(state[key], normalized)) continue;
      state[key] = normalized;
      autoApplied.set(key, normalized);
      needsRestart =
        applyOne(
          viewer,
          state,
          key,
          normalized,
          stages,
          capabilities,
          originals,
        ) || needsRestart;
    }
    if (needsRestart) restartRequired = true;
    requestRender();
    emit('autoTier');
    return state;
  };

  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveQualitySettings(settingsForPersistence(), {
        storage: initialStorage,
        profile,
      });
    }, 120);
  };

  const requestRender = () => {
    try {
      viewer.scene.requestRender?.();
    } catch {
      /* requestRenderMode=false 的常规渲染不需要 */
    }
  };

  const applyAll = () => {
    for (const row of QUALITY_SETTING_ROWS) {
      const value = state[row.key];
      applyOne(viewer, state, row.key, value, stages, capabilities, originals);
    }
    requestRender();
  };

  const set = (key, value) => {
    const row = QUALITY_ROW_BY_KEY.get(key);
    if (!row || row.type === 'info') return state;
    const next = normalizeQualitySettings({ ...state, [key]: value }, profile);
    const normalized = next[key];
    if (Object.is(state[key], normalized)) return state;
    state[key] = normalized;
    // 用户显式改过的键不再算「自动写入」，因此必须落盘。
    autoApplied.delete(key);
    customized = true;
    viewer.__qualityManaged = true;
    const needsRestart = applyOne(
      viewer,
      state,
      key,
      normalized,
      stages,
      capabilities,
      originals,
    );
    if (needsRestart) restartRequired = true;
    requestRender();
    scheduleSave();
    emit(key);
    return state;
  };

  const reset = () => {
    const defaults = qualityDefaults(profile);
    let needsRestart = false;
    for (const row of QUALITY_SETTING_ROWS) {
      if (Object.is(state[row.key], defaults[row.key])) continue;
      state[row.key] = defaults[row.key];
      needsRestart =
        applyOne(
          viewer,
          state,
          row.key,
          state[row.key],
          stages,
          capabilities,
          originals,
        ) || needsRestart;
    }
    if (needsRestart) restartRequired = true;
    customized = false;
    autoApplied.clear();
    viewer.__qualityManaged = false;
    requestRender();
    scheduleSave();
    emit('reset');
    return state;
  };

  const onBaseImageryChanged = () => applyImageryFilters(viewer, state);
  viewer.__baseImageryChanged?.addEventListener(onBaseImageryChanged);

  // The clock is created before the first applyAll so every shadow write sees
  // a real solar policy (night / high-altitude suppression), not the old
  // "just follow the toggle" state.
  const sunClock = createSunClock(viewer, {
    mode: state.sunTimeMode,
    onUpdate: () => applyShadows(viewer, state),
  });

  applyAll();
  sunClock.refresh();

  const controller = {
    state,
    profile,
    capabilities,
    get customized() {
      return customized;
    },
    get restartRequired() {
      return restartRequired;
    },
    set,
    reset,
    applyAutoTier,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh() {
      applyAll();
      emit('refresh');
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (saveTimer) clearTimeout(saveTimer);
      saveQualitySettings(settingsForPersistence(), {
        storage: initialStorage,
        profile,
      });
      sunClock.dispose();
      viewer.__baseImageryChanged?.removeEventListener(onBaseImageryChanged);
      for (const stage of Object.values(stages)) {
        if (stage) viewer.scene?.postProcessStages?.remove(stage);
      }
      stages.color = null;
      stages.dof = null;
      stages.lensFlare = null;
      listeners.clear();
      if (viewer.__quality === controller) viewer.__quality = null;
    },
  };
  viewer.__quality = controller;
  viewer.__qualityManaged = customized;
  return controller;
}

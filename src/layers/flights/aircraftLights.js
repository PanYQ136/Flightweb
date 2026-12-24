/**
 * FSLTL 机模灯光系统：航行灯 / 防撞信标 / 频闪 / 着陆灯光束。
 *
 * 官方依据：
 *  - BillboardCollection / Billboard（大小、颜色、深度测试）：
 *    https://cesium.com/learn/cesiumjs/ref-doc/Billboard.html
 *  - PostProcessStage（自定义 fragmentShader + 动态 uniforms）：
 *    https://cesium.com/learn/cesiumjs/ref-doc/PostProcessStage.html
 *  - 着色器写法参照官方 PostProcessStageLibrary（out_FragColor / v_textureCoordinates / colorTexture）
 *
 * 为什么光束用后期处理而不是 Primitive + 自定义材质：
 *  Cesium 的 Primitive 在 scene3DOnly=false 时会对几何体做 2D/哥伦布投影
 *  （PrimitivePipeline.js:172 与 Primitive.js:50818 读 boundingSphereCV），
 *  局部坐标几何体会抛错并中断整帧；而 ECEF 几何体又无法逐帧跟随飞机。
 *  同为自写着色器，屏幕空间光束既避开该限制，也不需要逐帧重建几何。
 *
 * 非官方自定（*）：灯位坐标（除 FSLTL 自带 4 个 LIGHT_BEACON 与 2 个 Spot 外为按包围盒推算）、
 *  闪烁频率与占空比、光点尺寸、光束长度/宽度/强度。
 */
import {
  BillboardCollection,
  Cartesian2,
  Cartesian3,
  Cartesian4,
  Color,
  Matrix4,
  PostProcessStage,
  SceneTransforms,
} from 'cesium';

/*
 * 灯位表按 [展向(右+), 垂向(上+), 前向(机头+)] 编写。
 * FSLTL 近景烘焙模型（B789/A359…）的 modelMatrix 局部轴是
 * (x 机头向前, y 右展向, z 向上)；旧模型/CSL 则是
 * (x 左展向, y 机尾向后, z 向上)。两者不能共用一套映射，否则灯点会
 * 绕机身转 90°，模型转弯时看起来在漂。
 */
export function toModelSpace([x, y, z], nearModel = true) {
  return nearModel ? [z, -x, y] : [-x, -z, y];
}

/**
 * B789 灯位表（源 glTF 坐标）。
 * beacon 四点取自 FSLTL 源节点（LIGHT_BEACON_01/02 机腹 ±9.8，LIGHT_BEACON_03 尾段 ±5.19）；
 * 着色取 FSLTL 的 ASOBO_macro_light：着陆灯暖白 (1, 0.817, 0.665)、锥角 61°、强度 10。
 */
const B789_LIGHTS = [
  // 航行灯：源坐标 +X 为机身右侧 ⇒ 左红右绿；坐标取翼尖实测顶点 (29.896, 2.720, -15.610)
  {
    id: 'nav-left',
    p: [-29.896, 2.72, -15.61],
    color: [1.0, 0.12, 0.1],
    size: 1.3,
    pattern: 'steady',
  },
  {
    id: 'nav-right',
    p: [29.896, 2.72, -15.61],
    color: [0.15, 1.0, 0.35],
    size: 1.3,
    pattern: 'steady',
  },
  // 尾航行灯：垂尾顶端后缘实测顶点 (0, 11.288, -34.421)
  {
    id: 'nav-tail',
    p: [0, 11.288, -34.421],
    color: [1.0, 0.96, 0.88],
    size: 1.2,
    pattern: 'steady',
  },
  // 防撞信标：四点直接取 FSLTL 源节点 LIGHT_BEACON_01/03 的网格中心
  {
    id: 'beacon-belly-l',
    p: [9.8, -2.54, 5.66],
    color: [1.0, 0.08, 0.06],
    size: 1.8,
    pattern: 'beacon',
  },
  {
    id: 'beacon-belly-r',
    p: [-9.8, -2.54, 5.66],
    color: [1.0, 0.08, 0.06],
    size: 1.8,
    pattern: 'beacon',
  },
  {
    id: 'beacon-tail-l',
    p: [5.19, 1.27, -32.4],
    color: [1.0, 0.08, 0.06],
    size: 1.5,
    pattern: 'beacon',
  },
  {
    id: 'beacon-tail-r',
    p: [-5.19, 1.27, -32.4],
    color: [1.0, 0.08, 0.06],
    size: 1.5,
    pattern: 'beacon',
  },
  // 频闪：与航行灯同位，翼尖
  {
    id: 'strobe-left',
    p: [-29.896, 2.72, -15.61],
    color: [1.0, 1.0, 1.0],
    size: 2.0,
    pattern: 'strobe',
  },
  {
    id: 'strobe-right',
    p: [29.896, 2.72, -15.61],
    color: [1.0, 1.0, 1.0],
    size: 2.0,
    pattern: 'strobe',
  },
  // 着陆灯：B787 在左右翼根前缘各一盏；坐标取 node8 翼根前缘实测点附近
  {
    id: 'landing-left',
    p: [4.0, -1.45, 5.2],
    color: [1.0, 0.82, 0.66],
    size: 1.8,
    pattern: 'landing',
  },
  {
    id: 'landing-right',
    p: [-4.0, -1.45, 5.2],
    color: [1.0, 0.82, 0.66],
    size: 1.8,
    pattern: 'landing',
  },
];

/** 闪烁包络：返回 0/1。相位自定* */
export function blinkBrightness(pattern, t) {
  if (pattern === 'steady') return 1;
  if (pattern === 'beacon') {
    const ph = (t % 1) * 1000;
    return ph < 70 || (ph > 180 && ph < 250) ? 1 : 0;
  }
  if (pattern === 'strobe') {
    const ph = (t % 1.2) * 1000;
    return ph < 50 || (ph > 140 && ph < 190) ? 1 : 0;
  }
  return 1;
}

const GLOW_SPRITE_DATA_URL =
  'data:image/png;base64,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';

/**
 * 径向渐变光点贴图（64×64 PNG，4119B）：由真实 Chrome 对原 canvas 实现
 * （中心 rgba(255,255,255,1) → 0.25 处 alpha 0.45 → 边缘 0 的 radialGradient，
 * fillRect 64×64 后 toDataURL('image/png')）的输出原样内联；如需改变光点外观，
 * 需同步替换此常量。内联用于避免冷启动首帧路径上同步创建 canvas 与
 * toDataURL（真实 GPU profile 实测约 290ms）。
 */
export function glowDataUrl() {
  return GLOW_SPRITE_DATA_URL;
}

const BEAM_FRAGMENT = `
uniform sampler2D colorTexture;
uniform vec4 u_beam0;      // xy = 灯口屏幕坐标，zw = 远端屏幕坐标（均归一化 0..1）
uniform vec4 u_beam1;
uniform vec2 u_viewport;
uniform vec3 u_color;
uniform float u_intensity0;
uniform float u_intensity1;
in vec2 v_textureCoordinates;

vec3 beam(vec2 px, vec4 b) {
  vec2 a = b.xy * u_viewport;
  vec2 z = b.zw * u_viewport;
  vec2 ab = z - a;
  float L = length(ab);
  if (L < 4.0) { return vec3(0.0); }
  vec2 ap = px - a;
  float t = clamp(dot(ap, ab) / (L * L), 0.0, 1.0);
  float d = length(ap - ab * t);
  float w = mix(2.5, 34.0, t);                    // 光束随距离张开*
  float m = smoothstep(w, w * 0.12, d) * pow(1.0 - t, 1.55);
  return vec3(m);
}

void main() {
  vec3 col = texture(colorTexture, v_textureCoordinates).rgb;
  if (u_intensity0 + u_intensity1 > 0.001) {
    vec2 px = v_textureCoordinates * u_viewport;
    float g = beam(px, u_beam0).r * u_intensity0 + beam(px, u_beam1).r * u_intensity1;
    col += u_color * clamp(g, 0.0, 1.0);
  }
  out_FragColor = vec4(col, 1.0);
}
`;

const BEAM_LENGTH = 40; // 米，着陆灯光束长度*
const BEAM_PEAK = 0.85; // 屏幕空间加色峰值*

/**
 * 创建一套机载灯光。返回 { update(timeSeconds, state, matrix), setGlow, setBeams, destroy, count }。
 * modelMatrix 由调用方持有；update 的第三个参数可传入每帧最新矩阵。
 */
export function createAircraftLights(
  scene,
  modelMatrix,
  {
    anchors = B789_LIGHTS,
    beams = true,
    beamAxis = [0, 0, BEAM_LENGTH],
    nearModel = true,
  } = {},
) {
  const map = (p) => toModelSpace(p, nearModel);
  const axisLocal = Cartesian3.fromArray(map(beamAxis));
  const sprite = glowDataUrl();
  const collection = new BillboardCollection({ scene });
  const entries = [];
  const lampLocal = [];

  for (const def of anchors) {
    const local = Cartesian3.fromArray(map(def.p));
    const bb = collection.add({
      image: sprite,
      position: Matrix4.multiplyByPoint(modelMatrix, local, new Cartesian3()),
      color: new Color(def.color[0], def.color[1], def.color[2], 1.0),
      // sizeInMeters 时 width/height 直接以米为单位；不显式给会取贴图像素尺寸（64 m）
      width: def.size,
      height: def.size,
      sizeInMeters: true,
      show: def.pattern !== 'landing',
      // 自发光灯点允许穿透机体，避免贴在蒙皮内部时被深度测试吞掉。
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    });
    entries.push({ def, billboard: bb, local });
    if (def.pattern === 'landing') lampLocal.push({ local, color: def.color });
  }
  scene.primitives.add(collection);

  // ---- 着陆灯光束：屏幕空间后期处理 ----
  const beamUniform = [
    new Cartesian4(-1, -1, -1, -1),
    new Cartesian4(-1, -1, -1, -1),
  ];
  const beamColor = new Color(
    lampLocal[0]?.color?.[0] ?? 1,
    lampLocal[0]?.color?.[1] ?? 0.85,
    lampLocal[0]?.color?.[2] ?? 0.7,
    1,
  );
  const beamIntensity = [0, 0];
  // uniform 回调每帧都会被 Cesium 调用；复用同一个对象，别每帧 new。
  const _scratchViewport = new Cartesian2();
  const _scratchBeamColor = new Cartesian3();
  const stage = new PostProcessStage({
    name: 'aircraft_landing_beam',
    fragmentShader: BEAM_FRAGMENT,
    uniforms: {
      u_beam0: () => beamUniform[0],
      u_beam1: () => beamUniform[1],
      u_viewport: () => {
        _scratchViewport.x = scene.canvas.clientWidth;
        _scratchViewport.y = scene.canvas.clientHeight;
        return _scratchViewport;
      },
      u_color: () => {
        _scratchBeamColor.x = beamColor.red;
        _scratchBeamColor.y = beamColor.green;
        _scratchBeamColor.z = beamColor.blue;
        return _scratchBeamColor;
      },
      u_intensity0: () => beamIntensity[0],
      u_intensity1: () => beamIntensity[1],
    },
  });
  if (beams) scene.postProcessStages.add(stage);

  const scr = new Cartesian2();
  const p0 = new Cartesian3();
  const p1 = new Cartesian3();
  const aheadLocal = new Cartesian3();
  const axisDir = new Cartesian3();
  const toCam = new Cartesian3();

  /**
   * 把一盏灯的世界坐标与沿 +X 的远端投影到屏幕（归一化 0..1，y 轴翻转），
   * 并返回朝向系数：光束正对/背对镜头时约为 0（屏幕上会退化成长直线，需淡出），垂直时约 1。
   */
  function projectLamp(lamp, matrix, outBeam) {
    Matrix4.multiplyByPoint(matrix, lamp.local, p0);
    const ahead = Cartesian3.clone(axisLocal, aheadLocal);
    Matrix4.multiplyByPoint(
      matrix,
      Cartesian3.add(lamp.local, ahead, aheadLocal),
      p1,
    );
    const w = scene.canvas.clientWidth;
    const h = scene.canvas.clientHeight;

    Cartesian3.subtract(p1, p0, axisDir);
    Cartesian3.normalize(axisDir, axisDir);
    Cartesian3.subtract(scene.camera.positionWC, p0, toCam);
    Cartesian3.normalize(toCam, toCam);
    const align = Math.abs(Cartesian3.dot(axisDir, toCam));
    const fade = Math.max(0, 1 - align * align);

    const s = SceneTransforms.worldToWindowCoordinates(scene, p0, scr);
    if (!s) {
      Cartesian4.unpack([-1, -1, -1, -1], outBeam);
      return 0;
    }
    const sx = s.x / w;
    const sy = 1 - s.y / h;
    const e = SceneTransforms.worldToWindowCoordinates(scene, p1, scr);
    if (!e) {
      outBeam.x = sx;
      outBeam.y = sy;
      outBeam.z = -1;
      outBeam.w = -1;
      return 0;
    }
    outBeam.x = sx;
    outBeam.y = sy;
    outBeam.z = e.x / w;
    outBeam.w = 1 - e.y / h;
    return fade;
  }

  let lastFade = 0;
  let enabledGlow = true;
  let enabledBeam = false;
  let forceAll = false;

  function update(timeSeconds, state = {}, matrix = modelMatrix) {
    const landingOn =
      enabledBeam && (state.landingLights ?? state.gearDown ?? false);
    for (const e of entries) {
      const { def, billboard, local } = e;
      Matrix4.multiplyByPoint(matrix, local, billboard.position);
      if (def.pattern === 'landing') {
        billboard.show = enabledGlow && !!landingOn;
        continue;
      }
      billboard.show =
        enabledGlow &&
        (forceAll || blinkBrightness(def.pattern, timeSeconds) > 0);
    }

    for (let i = 0; i < 2; i += 1) {
      const fade = lampLocal[i]
        ? projectLamp(lampLocal[i], matrix, beamUniform[i])
        : 0;
      if (i === 1) lastFade = fade;
      beamIntensity[i] = landingOn ? BEAM_PEAK * fade : 0;
    }
    return landingOn;
  }

  return {
    update,
    get count() {
      return entries.length;
    },
    debug: () => ({
      intensity: beamIntensity.slice(),
      beam0: [
        beamUniform[0].x,
        beamUniform[0].y,
        beamUniform[0].z,
        beamUniform[0].w,
      ],
      lastFade,
      camWC: Cartesian3.clone(scene.camera.positionWC),
      lampWC: Cartesian3.clone(p0),
      camDir: Cartesian3.clone(scene.camera.directionWC),
      camUp: Cartesian3.clone(scene.camera.upWC),
      axisX: Matrix4.multiplyByPointAsVector(
        modelMatrix,
        new Cartesian3(1, 0, 0),
        new Cartesian3(),
      ),
      axisZ: Matrix4.multiplyByPointAsVector(
        modelMatrix,
        new Cartesian3(0, 0, 1),
        new Cartesian3(),
      ),
      axisY: Matrix4.multiplyByPointAsVector(
        modelMatrix,
        new Cartesian3(0, 1, 0),
        new Cartesian3(),
      ),
      entries: entries.map((e) => ({
        id: e.def.id,
        local: [e.local.x, e.local.y, e.local.z],
        world: [
          e.billboard.position.x,
          e.billboard.position.y,
          e.billboard.position.z,
        ],
        show: e.billboard.show,
      })),
    }),
    setGlow(v) {
      enabledGlow = v;
    },
    setAllOn(v) {
      forceAll = !!v;
    },
    setBeams(v) {
      enabledBeam = v;
      if (!v) {
        beamIntensity[0] = 0;
        beamIntensity[1] = 0;
      }
    },
    destroy() {
      scene.primitives.remove(collection);
      if (beams) scene.postProcessStages.remove(stage);
    },
  };
}

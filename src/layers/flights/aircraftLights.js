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

/** 生成径向渐变光点贴图（canvas 离屏，无需外部资源） */
export function glowDataUrl() {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,0.45)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, s, s);
  return c.toDataURL('image/png');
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

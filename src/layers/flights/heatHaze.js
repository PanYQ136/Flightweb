/**
 * 发动机尾喷热浪（heat haze）后期处理。
 *
 * 官方依据：
 *  - PostProcessStage（自定义 fragmentShader + 动态 uniforms，uniform 值可以是每帧调用的函数）：
 *    https://cesium.com/learn/cesiumjs/ref-doc/PostProcessStage.html
 *  - 片元着色器写法（out_FragColor + v_textureCoordinates + colorTexture）：
 *    node_modules/@cesium/engine/Source/Scene/PostProcessStageLibrary.js
 *
 * 非官方自定（*）：噪声频率、扭曲像素幅度、遮罩半径、上升速度，均按观感调参。
 *
 * 用法：
 *   const haze = createEngineHeatHaze(viewer.scene, {
 *     centersWorld: () => [leftWorld, rightWorld], // 模型局部坐标转世界后的双发锚点
 *     radiusWorlds: () => [9, 9],                 // 每台发动机的热浪半径（米）
 *   });
 *   haze.setStrength(0.8);   // 0 关闭
 *
 *   旧用法仍兼容：只传 centerWorld + radiusWorld，会以单热源模式运行。
 */
import {
  Cartesian2,
  Cartesian3,
  PostProcessStage,
  SceneTransforms,
} from 'cesium';

const HEAT_FRAGMENT = `
uniform sampler2D colorTexture;
uniform vec2 u_center0;     // normalized texture coordinates
uniform vec2 u_center1;     // second engine; offscreen when unused
uniform vec2 u_viewport;    // pixels
uniform float u_radius0;    // pixels
uniform float u_radius1;
uniform float u_strength;
uniform float u_time;
in vec2 v_textureCoordinates;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float heatMask(vec2 px, vec2 center, float radius) {
  if (radius < 1.0) return 0.0;
  vec2 c = center * u_viewport;
  float d = length((px - c) * vec2(1.35, 0.62)) / radius;
  return smoothstep(1.0, 0.25, d);
}

void main() {
  vec2 uv = v_textureCoordinates;
  if (u_strength > 0.001) {
    vec2 px = uv * u_viewport;
    float m0 = heatMask(px, u_center0, u_radius0);
    float m1 = heatMask(px, u_center1, u_radius1);
    float mask = max(m0, m1);
    if (mask > 0.001) {
      float n1 = vnoise(vec2(px.x * 0.055, px.y * 0.05 - u_time * 0.9));
      float n2 = vnoise(vec2(px.x * 0.105 + 31.7, px.y * 0.085 - u_time * 1.45));
      vec2 warp = vec2((n1 - 0.5) * 7.5, (n2 - 0.5) * 4.5 - 1.6);
      uv += (warp * mask * u_strength) / u_viewport;
    }
  }
  out_FragColor = texture(colorTexture, uv);
}
`;

/**
 * @param scene Cesium Scene
 * @param opts {
 *   centerWorld?: () => Cartesian3,     单热源：机体锚点世界坐标
 *   centersWorld?: () => Cartesian3[],  双热源：发动机世界坐标数组
 *   radiusWorld?: () => number,         单热源半径（米）
 *   radiusWorlds?: () => number[],      双热源半径（米）
 *   radiusScale?: number,               遮罩半径系数，默认 0.28
 * }
 */
export function createEngineHeatHaze(
  scene,
  { centerWorld, centersWorld, radiusWorld, radiusWorlds, radiusScale = 0.28 },
) {
  const win = new Cartesian2();
  const centersUv = [new Cartesian2(-1e6, -1e6), new Cartesian2(-1e6, -1e6)];
  const radiiPx = [0, 0];
  let strength = 0;

  function projectCenter(world, radiusM, index) {
    if (!world) {
      centersUv[index].x = -1e6;
      centersUv[index].y = -1e6;
      radiiPx[index] = 0;
      return;
    }
    const p = SceneTransforms.worldToWindowCoordinates(scene, world, win);
    const w = scene.canvas.clientWidth;
    const h = scene.canvas.clientHeight;
    if (!p) {
      centersUv[index].x = -1e6;
      centersUv[index].y = -1e6;
      radiiPx[index] = 0;
      return;
    }
    centersUv[index].x = p.x / w;
    centersUv[index].y = 1 - p.y / h;

    const r = Number.isFinite(radiusM) && radiusM > 0 ? radiusM : 9;
    const offset = Cartesian3.add(
      world,
      Cartesian3.multiplyByScalar(Cartesian3.UNIT_Z, r, new Cartesian3()),
      new Cartesian3(),
    );
    const q = SceneTransforms.worldToWindowCoordinates(
      scene,
      offset,
      new Cartesian2(),
    );
    radiiPx[index] = q
      ? Math.max(18, Math.hypot(q.x - p.x, q.y - p.y) * radiusScale)
      : 36;
  }

  function update() {
    const worlds = centersWorld
      ? centersWorld()
      : centerWorld
        ? [centerWorld()]
        : [];
    const radii = radiusWorlds
      ? radiusWorlds()
      : radiusWorld
        ? [radiusWorld()]
        : [];
    projectCenter(worlds[0], radii[0], 0);
    projectCenter(worlds[1], radii[1], 1);
  }

  const stage = new PostProcessStage({
    name: 'engine_heat_haze',
    fragmentShader: HEAT_FRAGMENT,
    uniforms: {
      u_center0: () => {
        update();
        return centersUv[0];
      },
      u_center1: () => centersUv[1],
      u_viewport: () =>
        new Cartesian2(scene.canvas.clientWidth, scene.canvas.clientHeight),
      u_radius0: () => radiiPx[0],
      u_radius1: () => radiiPx[1],
      u_strength: () => strength,
      u_time: () => performance.now() / 1000,
    },
  });
  scene.postProcessStages.add(stage);

  return {
    stage,
    setStrength(v) {
      strength = Math.max(0, Math.min(1, v));
    },
    get strength() {
      return strength;
    },
    debug: () => ({
      strength,
      centers: centersUv.map((c) => [c.x, c.y]),
      radiiPx: radiiPx.slice(),
    }),
    destroy() {
      scene.postProcessStages.remove(stage);
    },
  };
}

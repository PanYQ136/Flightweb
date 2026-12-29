/**
 * 近景涂装着色器：FSLTL 官方贴图采样与无涂装底漆。
 *
 * 真涂装路线：直接把 FSLTL-Liveries 的贴图挂成 sampler2D，按 UV 采样，
 * 输出航司原始贴图（logo、文字、腰线渐变）；贴图缺失时用 basePaintShaderFor
 * 输出纯白机身，避免 Cesium 默认 1×1 黑贴图把整机压成灰块。
 *
 * 官方依据：
 *  - Cesium CustomShader 文档示例：uniform 必须显式声明
 *    `type: UniformType.SAMPLER_2D`，value 用 `new TextureUniform({ url })`
 *    （node_modules/@cesium/engine/Source/Scene/Model/CustomShader.js:100-116）
 *  - fragmentMain 内可直接读 `fsInput.attributes.texCoord_0`（同上 :116）
 */
import * as Cesium from 'cesium';
import { AIRCRAFT_FILL_GLSL } from '../../../render/aircraftModelLighting.js';

const MAX_TEXTURE_SHADERS = 48;
const texCache = new Map();

function rememberLru(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * 真涂装路线：FSLTL-Liveries 贴图直接挂 sampler2D，按 UV 采样，输出航司原始
 * 贴图（logo、文字、腰线渐变）。
 *
 * 前置条件（已由 tools/normalize-near-uv.mjs 批量完成）：
 *  - GLB 里 COLOR_0 已剥离（否则会被乘进 baseColor 导致偏色）
 *  - UV 的 V 已整体翻转为 1-v（MSFS 图集朝向与 glTF 相反）
 */
export function liveryTextureShaderFor(texUrl) {
  if (!texUrl) return null;
  const hit = texCache.get(texUrl);
  if (hit) {
    rememberLru(texCache, texUrl, hit, MAX_TEXTURE_SHADERS);
    return hit;
  }
  const shader = new Cesium.CustomShader({
    uniforms: {
      u_livery: {
        type: Cesium.UniformType.SAMPLER_2D,
        value: new Cesium.TextureUniform({ url: texUrl }),
      },
      // 实机场景太阳光 + 环境贴图会把 0.95 的白机身推到过曝，航司色几乎看不见。
      // 整体压暗到 0.72，保留 PBR 立体感的同时让腰线/尾翼色显出来。
      u_gain: { type: Cesium.UniformType.FLOAT, value: 0.72 },
    },
    varyings: { v_liveryUv: Cesium.VaryingType.VEC2 },
    vertexShaderText: /* glsl */ `
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_liveryUv = vsInput.attributes.texCoord_0;
      }`,
    fragmentShaderText: /* glsl */ `
      ${AIRCRAFT_FILL_GLSL}
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec2 uv = v_liveryUv;
        uv.y = 1.0 - uv.y;
        vec4 t = texture(u_livery, uv);
        // 部分 FSLTL 涂装是「透明底贴花」（如 b77w_SDM 97%、b744f_CPA 90%
        // 像素 alpha=0），透明区 RGB 存的是深灰/黑。直接写 t.rgb 会把尾翼、
        // 机翼刷成黑块；glTF 2.0 §3.9.2 规定 baseColor 必须按 alpha 合成，
        // 这里按白底漆做 over 合成，透明区回落到机身白。
        vec3 base = vec3(0.93, 0.94, 0.96);
        material.diffuse = mix(base, t.rgb, clamp(t.a, 0.0, 1.0)) * u_gain;
        // 与 AIRCRAFT_FILL_SHADER 同一套补光，但按基色缩放，避免白色蒙纱。
        applyAircraftFill(material);
      }`,
  });
  rememberLru(texCache, texUrl, shader, MAX_TEXTURE_SHADERS);
  return shader;
}

/**
 * 无涂装底漆：航司贴图缺失时用纯白机身，而不是让 Cesium 的 1×1 默认
 * 黑贴图把整机压成灰块。只用于 `liveryMode === 'shader'` 且 `liveryTex`
 * 为 null 的近景机型；有贴图仍走 `liveryTextureShaderFor`。
 */
let basePaintShader = null;

export function basePaintShaderFor() {
  if (basePaintShader) return basePaintShader;
  basePaintShader = new Cesium.CustomShader({
    fragmentShaderText: /* glsl */ `
      ${AIRCRAFT_FILL_GLSL}
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        material.diffuse = vec3(0.93, 0.94, 0.96);
        material.roughness = 0.55;
        // 与 AIRCRAFT_FILL_SHADER 同一套补光，但按基色缩放，避免白色蒙纱。
        applyAircraftFill(material);
      }`,
  });
  return basePaintShader;
}

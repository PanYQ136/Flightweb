/**
 * 近景涂装着色器 —— 用 COLOR_0 里的"分区权重"和航司配色现场混色。
 *
 * 为什么不用贴图：FSLTL 源 glTF 的 UV 全系损坏（见 涂装接入与UV问题.md），
 * 且 2907 套涂装按航司预生成 GLB 要 6 GB 磁盘。改为每机型只存 1 份几何、
 * 把航司配色降级成 uniform，65 机型总共约 40 MB。
 *
 * 官方依据：
 *  - Cesium CustomShader 文档示例直接读 `vsInput.attributes.color_0`
 *    （node_modules/@cesium/engine/Source/Scene/Model/CustomShader.js:110）
 *  - glTF 2.0 §3.7.2.1：COLOR_0 参与 baseColor 计算
 *
 * 通道约定（与 tools/tag-near-parts.mjs 对应）：
 *   R = 风挡/雷达罩权重
 *   G = 垂尾权重
 *   B = 腰线/机腹带权重
 *   A = 机翼/短舱权重
 *   机身白 = 1 - (R+G+B+A)
 */
import * as Cesium from 'cesium';

const srgbToLinear = (c) => {
  const s = Math.max(0, Math.min(255, c)) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

const vec3 = (rgb) => new Cesium.Cartesian3(srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2]));

const VERTEX_SHADER = /* glsl */ `
  void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
    v_tag = vsInput.attributes.color_0;
  }`;

const FRAGMENT_SHADER = /* glsl */ `
  void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
    vec4 t = v_tag;
    float bodyW = clamp(1.0 - (t.r + t.g + t.b + t.a), 0.0, 1.0);
    vec3 c = u_body * bodyW + u_tail * t.g + u_accent * t.b + u_neutral * t.a + u_glass * t.r;
    material.diffuse = c;
  }`;

const cache = new Map();

/** 按配色取（并缓存）CustomShader 实例；同配色共用一个，不重复编译。 */
export function liveryShaderFor(palette) {
  const p = palette || {};
  const key = [
    (p.body || []).join(','), (p.tail || []).join(','), (p.accent || []).join(','),
    (p.neutral || []).join(','), (p.glass || []).join(','),
  ].join('|');
  const hit = cache.get(key);
  if (hit) return hit;
  const shader = new Cesium.CustomShader({
    uniforms: {
      u_body: { type: Cesium.UniformType.VEC3, value: vec3(p.body || [246, 248, 251]) },
      u_tail: { type: Cesium.UniformType.VEC3, value: vec3(p.tail || [140, 148, 158]) },
      u_accent: { type: Cesium.UniformType.VEC3, value: vec3(p.accent || [140, 148, 158]) },
      u_neutral: { type: Cesium.UniformType.VEC3, value: vec3(p.neutral || [232, 235, 240]) },
      u_glass: { type: Cesium.UniformType.VEC3, value: vec3(p.glass || [32, 44, 60]) },
    },
    varyings: { v_tag: Cesium.VaryingType.VEC4 },
    vertexShaderText: VERTEX_SHADER,
    fragmentShaderText: FRAGMENT_SHADER,
  });
  cache.set(key, shader);
  return shader;
}

export function liveryShaderCacheSize() {
  return cache.size;
}

/**
 * 真涂装路线：直接把 FSLTL-Liveries 的贴图挂成 sampler2D，按 UV 采样。
 *
 * 与顶点色路线（liveryShaderFor）的区别：这里输出的是航司原始贴图，
 * 有 logo、文字、腰线渐变，不再是纯色块。
 *
 * 前置条件（已由 tools/normalize-near-uv.mjs 批量完成）：
 *  - GLB 里 COLOR_0 已剥离（否则会被乘进 baseColor 导致偏色）
 *  - UV 的 V 已整体翻转为 1-v（MSFS 图集朝向与 glTF 相反）
 *
 * 官方依据：
 *  - Cesium CustomShader 文档示例：uniform 必须显式声明
 *    `type: UniformType.SAMPLER_2D`，value 用 `new TextureUniform({ url })`
 *    （node_modules/@cesium/engine/Source/Scene/Model/CustomShader.js:100-116）
 *  - fragmentMain 内可直接读 `fsInput.attributes.texCoord_0`（同上 :116）
 */
const texCache = new Map();

export function liveryTextureShaderFor(texUrl) {
  if (!texUrl) return null;
  const hit = texCache.get(texUrl);
  if (hit) return hit;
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
    fragmentShaderText: /* glsl */ `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec2 uv = fsInput.attributes.texCoord_0;
        // 官方 FSLTL 底模的 V 轴与导出图集相反：实测 Air China/Air France/
        // British Airways/ACA/FedEx 等 9 个族翻 V 后尾翼、文字、腰线才归位。
        uv.y = 1.0 - uv.y;
        vec4 t = texture(u_livery, uv);
        material.diffuse = t.rgb * u_gain;
      }`,
  });
  texCache.set(texUrl, shader);
  return shader;
}

export function liveryTextureShaderCacheSize() {
  return texCache.size;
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
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        material.diffuse = vec3(0.93, 0.94, 0.96);
        material.roughness = 0.55;
      }`,
  });
  return basePaintShader;
}

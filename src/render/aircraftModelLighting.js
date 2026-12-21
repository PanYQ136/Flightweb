// @ts-check
/**
 * Lighting options shared by every aircraft 3D model (Flights, Local ADS-B).
 *
 * Cesium gives each Model a dynamic environment map: it renders the sky around
 * the model and reads the result back from the GPU (`readPixels`) to light it,
 * when the model is first placed and again when it moves more than 1 km, when
 * the scene's atmosphere settings change, or every scene hour under sunlight
 * lighting. Aircraft models take 94% of their surface from the class colour
 * (`colorBlendAmount`), so that lighting contributes little; without it they
 * are lit from Cesium's default spherical harmonics. Measured 2026-10-24
 * (Intel Arc, Google 3D, ~150 models in the scene): GPU per frame at rest
 * 14.3-14.8 -> 12.1-12.5 ms.
 */
import { CustomShader } from 'cesium';

export const AIRCRAFT_ENVIRONMENT_MAP_OPTIONS = Object.freeze({
  enabled: false,
});

/**
 * 机模补光：任何太阳高度下都不让机体黑成剪影，同时不把涂装冲成白纱。
 *
 * 背景：场景直射光就是 Cesium 的 `SunLight`（`scene.light`），它只有方向、
 * 没有"太阳落山后衰减"——太阳一过地平线，方向翻到地面以下，反而把机体
 * 顶面照亮；而在晨昏（太阳高度 0°~10°）光线贴着地平线掠过，正对镜头的
 * 那一面拿不到多少 N·L，傍晚实测机体平均亮度只有 ~57/255，看起来就是
 * "模型特别黑"。
 *
 * 做法：用官方 `CustomShader` 往 `czm_modelMaterial.emissive` 里加一层
 * **按基色缩放的低强度自发光**（线性空间），而不是固定白色。白色补光会
 * 把白机身、深色舷窗和航司腰线一起抬亮，远看就像整机蒙了一层纱；改用
 * `material.diffuse` 后，补光只回收背光面的亮度下限，颜色和明暗对比仍然
 * 保留。0.015 的极小中性底只负责避免纯黑贴图在夜里完全消失。
 * 官方依据：
 *  - CustomShader / czm_modelMaterial（emissive 字段、线性空间）：
 *    https://cesium.com/learn/cesiumjs/ref-doc/CustomShader.html
 *  - Model 光照阶段：node_modules/@cesium/engine/Source/Shaders/Model/
 *    LightingStageFS.glsl（`color = directColor + material.emissive`）
 */
export const AIRCRAFT_FILL_GLSL = /* glsl */ `
  void applyAircraftFill(inout czm_modelMaterial material) {
    // 只补背光/掠射面：正对太阳的一面 N·L 高，补光接近 0，白天高光不被
    // 冲掉；晨昏时整块机顶 N·L 很低，补光拉满，机体不再黑成剪影。
    vec3 n = normalize(material.normalEC);
    vec3 l = normalize(czm_lightDirectionEC);
    float ndl = max(dot(n, l), 0.0);
    float backlight = 1.0 - smoothstep(0.0, 0.55, ndl);
    material.emissive += (material.diffuse * 0.30 + vec3(0.015)) * backlight;
  }
`;

export const AIRCRAFT_FILL_SHADER = new CustomShader({
  fragmentShaderText: `${AIRCRAFT_FILL_GLSL}
    void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
      applyAircraftFill(material);
    }
  `,
});

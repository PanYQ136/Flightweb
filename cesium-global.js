/**
 * 静态验证台用的 Cesium 全局桥。
 *
 * 现有 flight-web 模块从 'cesium' 导入具名符号；静态服务器没有 Vite，
 * 因此用 import map 把 'cesium' 指到这里，再从 window.Cesium 转出所需符号。
 * 只导出演示页与三个运行时模块实际用到的 API，避免复制整份 Cesium。
 */
const C = window.Cesium;

export const BillboardCollection = C.BillboardCollection;
export const Cartesian2 = C.Cartesian2;
export const Cartesian3 = C.Cartesian3;
export const Cartesian4 = C.Cartesian4;
export const Color = C.Color;
export const CustomShader = C.CustomShader;
export const EllipsoidTerrainProvider = C.EllipsoidTerrainProvider;
export const GridMaterialProperty = C.GridMaterialProperty;
export const HeadingPitchRange = C.HeadingPitchRange;
export const HeadingPitchRoll = C.HeadingPitchRoll;
export const Math = C.Math;
export const NearFarScalar = C.NearFarScalar;
export const PointPrimitiveCollection = C.PointPrimitiveCollection;
export const Matrix4 = C.Matrix4;
export const Matrix3 = C.Matrix3;
export const Model = C.Model;
export const PostProcessStage = C.PostProcessStage;
export const Quaternion = C.Quaternion;
export const SceneTransforms = C.SceneTransforms;
export const Transforms = C.Transforms;
export const TranslationRotationScale = C.TranslationRotationScale;
export const UniformType = C.UniformType;
export const TextureUniform = C.TextureUniform;
export const Viewer = C.Viewer;

export default C;

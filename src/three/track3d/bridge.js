/** 航迹 3D 懒加载桥：UI 只 import 本文件，真正 three 舞台按需动态加载。 */
export async function loadTrack3dStage(options) {
  const mod = await import('./stage.js');
  return mod.createTrack3dStage(options);
}

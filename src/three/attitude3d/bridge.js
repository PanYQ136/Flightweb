/** 姿态仪表懒加载桥：UI 只 import 本文件，真正 three 舞台按需动态加载。 */
export async function loadAttitude3dStage(options) {
  const mod = await import('./stage.js');
  return mod.createAttitude3dStage(options);
}

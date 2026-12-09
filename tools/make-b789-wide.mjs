// 由 b789-anim.glb 生成无贴图、双面、保留起落架几何的 b789-wide.glb
// 依据：官方流水线 tools/tag-near-parts.mjs 的做法（去贴图 + 双面 + OPAQUE），
// 但跳过其"剔除低位起落架"步骤，因为 b789 的 rest 姿态起落架并未错位。
import { NodeIO } from '@gltf-transform/core';
import path from 'node:path';

const SRC = 'D:/FlightWeb/01-运行核心/flight-web/public/models/fsltl/b789/b789-anim.glb';
const OUT = 'D:/FlightWeb/01-运行核心/flight-web/public/models/fsltl/b789/b789-wide.glb';

const io = new NodeIO();
const doc = await io.read(SRC);
const root = doc.getRoot();

for (const mat of root.listMaterials()) {
  for (const slot of ['BaseColorTexture', 'MetallicRoughnessTexture', 'NormalTexture', 'EmissiveTexture', 'OcclusionTexture']) {
    const tex = mat[`get${slot}`]?.();
    if (tex) mat[`set${slot}`](null);
  }
  mat.setBaseColorFactor([0.78, 0.78, 0.8, 1]);
  mat.setMetallicFactor(0.05);
  mat.setRoughnessFactor(0.85);
  mat.setDoubleSided(true);
  mat.setAlphaMode('OPAQUE');
  mat.setEmissiveFactor([0, 0, 0]);
}
// 去掉不再被引用的贴图/采样器，减小体积
for (const tex of root.listTextures()) tex.dispose();
for (const img of root.listTextures()) img.dispose();

await io.write(OUT, doc);
console.log('written', OUT);


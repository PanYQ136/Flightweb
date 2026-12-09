#!/usr/bin/env node
/**
 * FSLTL 资产工具链封装（官方 @gltf-transform/cli 4.x）
 *
 * 依据：
 *   - glTF Transform CLI 官方文档 https://www.gltf-transform.dev/cli
 *     （inspect / validate / optimize / etc1s / uastc / meshopt / simplify / join）
 *   - Cesium Model 支持 KHR_texture_basisu / KHR_draco_mesh_compression / KHR_texture_transform
 *
 * 用法：
 *   node tools/fsltl-pack.mjs inspect  <in.glb>
 *   node tools/fsltl-pack.mjs validate <in.glb>
 *   node tools/fsltl-pack.mjs pack     <in.glb> <out.glb> [--ktx2] [--simplify 0.5] [--lod]
 *
 * 说明：
 *   --ktx2      颜色贴图 → KTX2/ETC1S，法线/ORM → KTX2/UASTC（分槽压缩，Cesium 社区建议）
 *   --simplify  简化比例（生成 LOD1/LOD2 用），0.5 = 保留一半三角
 *   --lod       打包 LOD 档位时跳过贴图压缩（远景档另走 512 ETC1S 批量）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BIN = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function run(args, label) {
  process.stdout.write(`\n$ gltf-transform ${args.join(' ')}\n`);
  const r = spawnSync(BIN, ['gltf-transform', ...args], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) throw new Error(`${label} 失败（exit ${r.status}）`);
}

function parse(argv) {
  const o = { cmd: argv[2] };
  const pos = [];
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ktx2') o.ktx2 = true;
    else if (a === '--lod') o.lod = true;
    else if (a === '--simplify') o.simplify = Number(argv[++i]);
    else pos.push(a);
  }
  o.pos = pos;
  return o;
}

function main() {
  const o = parse(process.argv);
  if (!o.cmd || !o.pos[0]) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
    process.exit(o.cmd ? 1 : 0);
  }

  if (o.cmd === 'inspect') {
    run(['inspect', o.pos[0]], 'inspect');
    return;
  }
  if (o.cmd === 'validate') {
    run(['validate', o.pos[0]], 'validate');
    return;
  }
  if (o.cmd === 'pack') {
    const [, src, dst] = o.pos;
    if (!src || !dst) throw new Error('pack 需要 <in.glb> <out.glb>');
    if (!fs.existsSync(src)) throw new Error(`找不到 ${src}`);
    // 1) 材料合并 + 去重 + 剪枝 + meshopt（几何+动画），weld 提升压缩率
    run(['optimize', src, dst, '--compress', 'meshopt', '--texture-compress', 'false'], 'optimize');
    // 2) 可选简化（LOD 档）
    if (o.simplify && o.simplify > 0 && o.simplify < 1) {
      const tmp = dst.replace(/\.glb$/i, `.simplify.glb`);
      run(['simplify', dst, tmp, '--ratio', String(o.simplify), '--error', '0.001'], 'simplify');
      fs.rmSync(dst, { force: true });
      fs.renameSync(tmp, dst);
    }
    // 3) KTX2 分槽压缩（颜色 ETC1S / 其余 UASTC）
    if (o.ktx2 && !o.lod) {
      run(['etc1s', dst, dst, '--slots', 'baseColor'], 'etc1s(baseColor)');
      run(['uastc', dst, dst, '--slots', 'normalTexture,occlusionTexture,metallicRoughnessTexture'], 'uastc(normal/orm)');
    }
    const kb = (fs.statSync(dst).size / 1024).toFixed(1);
    console.log(`\n✓ ${path.basename(dst)}  ${kb} KB`);
    return;
  }
  throw new Error(`未知命令：${o.cmd}（可用：inspect | validate | pack）`);
}

main();

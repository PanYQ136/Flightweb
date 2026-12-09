#!/usr/bin/env node
/**
 * FSLTL 动画姿态烘焙器：把 MSFS simvar 驱动的 glTF 动画关键帧
 * 导出成运行时可用的「simvar -> 节点姿态」映射 JSON。
 *
 * 原理：FSLTL 的动画不是时间轴片段，而是 Asobo 导出器把 simvar 值
 * 映射成动画时间（0..tmax）。这里按通道原样保留关键帧（LINEAR），
 * 运行时按 norm(0..1)*tmax 采样并写 Cesium ModelNode.matrix（官方 API）。
 *
 * 用法：
 *   node tools/bake-poses.mjs --src <机型目录> [--variant GE] [--lod LOD0] --out <poses.json>
 */
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const o = { variant: 'GE', lod: 'LOD0' };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--src') o.src = argv[++i];
    else if (k === '--variant') o.variant = argv[++i].toUpperCase();
    else if (k === '--lod') o.lod = argv[++i].toUpperCase();
    else if (k === '--out') o.out = argv[++i];
    else throw new Error(`未知参数：${k}`);
  }
  if (!o.src || !o.out) throw new Error('必须提供 --src 与 --out');
  return o;
}

/** glTF accessor 读取（仅 FLOAT，支持 byteStride） */
function makeReader(gltf, bin) {
  const nComp = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  return (ai) => {
    const a = gltf.accessors[ai];
    if (a.componentType !== 5126) throw new Error(`accessor ${ai} 非 FLOAT：${a.componentType}`);
    const bv = gltf.bufferViews[a.bufferView];
    const n = nComp[a.type];
    const stride = bv.byteStride || n * 4;
    const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
    const out = [];
    for (let i = 0; i < a.count; i++) {
      const row = [];
      for (let c = 0; c < n; c++) row.push(bin.readFloatLE(base + i * stride + c * 4));
      out.push(n === 1 ? row[0] : row);
    }
    return out;
  };
}

const r6 = (v) => (Array.isArray(v) ? v.map(r6) : Number(v.toFixed(6)));

/** 单通道关键帧上限：超限按均匀抽稀（保首尾），姿态动画线性/slerp 采样后视觉无损 */
const MAX_KEYS = 240;

function decimate(track) {
  const keys = track.keys;
  if (keys.length <= MAX_KEYS) return track;
  const step = (keys.length - 1) / (MAX_KEYS - 1);
  const out = [];
  for (let i = 0; i < MAX_KEYS; i++) out.push(keys[Math.round(i * step)]);
  out[out.length - 1] = keys[keys.length - 1];
  return { interp: track.interp, keys: out };
}

function bake(opt) {
  const src = path.resolve(opt.src);
  const modelDir = path.join(src, `Model.${opt.variant}`);
  const root = fs.existsSync(modelDir) ? modelDir : src;
  const files = fs.readdirSync(root).filter((f) => f.toLowerCase().endsWith('.gltf'));
  const file = files.find((f) => f.toUpperCase().includes(`-${opt.lod}`)) || files.find((f) => f.toUpperCase().includes(opt.lod));
  if (!file) throw new Error(`找不到 ${opt.lod} glTF：${files.join(', ')}`);
  const gltf = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const binUri = gltf.buffers[0].uri;
  const bin = fs.readFileSync(path.join(root, decodeURIComponent(binUri)));
  const read = makeReader(gltf, bin);

  const anims = {};
  for (const a of gltf.animations || []) {
    const times = a.samplers.map((s) => read(s.input));
    const tmax = Math.max(...times.map((t) => t[t.length - 1]));
    // 按目标节点聚合：{ node: { rest, tracks: { translation|rotation|scale: [[t,...v],...] } } }
    const nodes = {};
    for (const ch of a.channels) {
      const node = gltf.nodes[ch.target.node];
      const name = node.name || `node_${ch.target.node}`;
      const s = a.samplers[ch.sampler];
      const t = read(s.input);
      const v = read(s.output);
      if (s.interpolation !== 'LINEAR' && s.interpolation !== 'STEP') {
        throw new Error(`不支持的插值：${s.interpolation}`);
      }
      nodes[name] = nodes[name] || {
        rest: { t: node.translation || [0, 0, 0], r: node.rotation || [0, 0, 0, 1], s: node.scale || [1, 1, 1] },
        tracks: {},
      };
      nodes[name].tracks[ch.target.path] = decimate({
        interp: s.interpolation,
        keys: t.map((ti, i) => [ti, ...(Array.isArray(v[i]) ? v[i] : [v[i]])]),
      });
    }
    anims[a.name] = { tmax: r6(tmax), nodes };
  }

  const out = {
    model: path.basename(src), variant: opt.variant, lod: opt.lod, source: file,
    note: 'norm(0..1)*tmax 采样；translation/rotation 关键帧为绝对局部 TRS，直接覆盖节点矩阵',
    anims,
  };
  // 精简体积：6 位小数
  const json = JSON.stringify(out, (k, v) => (typeof v === 'number' ? r6(v) : v));
  fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
  fs.writeFileSync(opt.out, json);
  const nCh = Object.values(anims).reduce((s, a) => s + Object.values(a.nodes).reduce((x, n) => x + Object.keys(n.tracks).length, 0), 0);
  console.log(`动画 ${Object.keys(anims).length} 条，节点 ${Object.values(anims).reduce((s, a) => s + Object.keys(a.nodes).length, 0)} 个，通道 ${nCh} 条`);
  console.log(`输出：${opt.out}  ${(fs.statSync(opt.out).size / 1024).toFixed(1)} KB`);
}

bake(parseArgs(process.argv));
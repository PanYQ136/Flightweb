/**
 * build-near-models.mjs —— 批量把 FSLTL 机型做成"近景分区标签模型"。
 *
 * 流水线（每机型）：
 *   1. 从 FSLTL-full zip 只解压 SimObjects/Airplanes/FSLTL_<TYPE>/（Zip64 前缀解压）
 *   2. fsltl-to-glb.mjs：LOD0、去动画、保留命名节点、无涂装 → 临时 GLB
 *   3. tag-near-parts.mjs：写 COLOR_0 分区权重、剪掉贴图数据、双面材质、OPAQUE
 *   4. 记录 bbox / 翼展 / 腹部高度 / 半径 → near-models.json
 *
 * 用法：
 *   node tools/build-near-models.mjs --types A320,B738,A20N --out public/models/fsltl
 *   node tools/build-near-models.mjs --types A320 --force
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { unzipPrefix } from './zip-prefix.mjs';

const PROJ = 'D:\\FlightWeb\\flight-web';
const NODE = process.execPath;
const ZIP = 'D:\\System\\文档\\Doubao\\fsltl\\FSLTL-full-1.7.0.zip';
const WORK = 'D:\\System\\文档\\Doubao\\fsltl\\work\\models';

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);
const types = (arg('--types', 'A320')).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const OUT = path.resolve(arg('--out', path.join(PROJ, 'public', 'models', 'fsltl')));
const FORCE = has('--force');

const run = (args, label) => {
  const r = spawnSync(NODE, args, { cwd: PROJ, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${label} 失败: ${(r.stderr || r.stdout || '').split(/\r?\n/).slice(-3).join(' ')}`);
  return r.stdout || '';
};

const detectVariant = (src) => {
  let dirs = [];
  try {
    // FSLTL 里目录名大小写不一（A320 是 model.CFM、B738 是 Model.GE），统一按小写比较
    dirs = fs.readdirSync(src, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.toLowerCase().startsWith('model.'))
      .map((d) => d.name.slice(6).toUpperCase());
  } catch { return 'GE'; }
  if (!dirs.length) return 'GE';
  for (const p of ['CFM', 'GE', 'IAE', 'RR', 'PW']) if (dirs.includes(p)) return p;
  return dirs.sort()[0];
};

const results = [];
for (const type of types) {
  const family = type.toLowerCase();
  const src = path.join(WORK, type);
  const outWide = path.join(OUT, family, `${family}-wide.glb`);
  const outLine = path.join(OUT, family, `${family}-line.glb`);
  if (fs.existsSync(outWide) && fs.existsSync(outLine) && !FORCE) {
    console.log(`[skip] ${type} 已存在`);
    results.push({ type, family, ok: true, skipped: true, out: outWide, mb: +(fs.statSync(outWide).size / 1048576).toFixed(2) });
    continue;
  }
  try {
    const hasModel = fs.existsSync(src) && fs.readdirSync(src).some((d) => d.toLowerCase().startsWith('model.'));
    if (!hasModel) {
      console.log(`[unzip] ${type}`);
      const t0 = Date.now();
      const n = unzipPrefix(ZIP, `SimObjects/Airplanes/FSLTL_${type}/`, src);
      console.log(`  ${n.length} 文件 / ${(n.reduce((s, x) => s + x.size, 0) / 1048576).toFixed(1)} MB / ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    }
    const variant = detectVariant(src);
    const tmp = path.join(WORK, `_tmp-${family}.glb`);
    console.log(`[convert] ${type} variant=${variant}`);
    const out = run([
      path.join(PROJ, 'tools', 'fsltl-to-glb.mjs'),
      '--src', src, '--variant', variant, '--lod', 'LOD0', '--out', tmp,
      '--max-mb', '16', '--max-tex', '512', '--simplify', '0', '--keep-nodes', '--drop-anims',
    ], 'fsltl-to-glb');
    const mbLine = out.split(/\r?\n/).find((l) => l.includes('输出：')) || '';
    if (!fs.existsSync(tmp)) throw new Error('转换未产出 GLB');

    // 两套版式：wide（机腹大面积色块）/ line（窗下细腰线），运行时按航司 style 选
    fs.mkdirSync(path.join(OUT, family), { recursive: true });
    let info = null;
    for (const [style, outGlb] of [['wide', outWide], ['line', outLine]]) {
      console.log(`[tag] ${type} ${style}`);
      const tagOut = run([path.join(PROJ, 'tools', 'tag-near-parts.mjs'), tmp, outGlb, '--style', style], 'tag-near-parts');
      info = JSON.parse(tagOut.slice(tagOut.indexOf('{')));
    }
    fs.rmSync(tmp, { force: true });
    results.push({
      type, family, ok: true, out: outWide, outLine, mb: info.mb,
      L: info.span.L, H: info.span.H, wingspan: info.span.wingspan,
      noseAtPlusX: info.noseAtPlusX,
      bellyM: +Math.abs(info.bbox.min[1]).toFixed(2),
      radiusM: +Math.hypot(info.span.L / 2, info.span.wingspan / 2).toFixed(1),
    });
    console.log(`  -> ${family}-{wide,line}.glb ${info.mb} MB  L=${info.span.L} span=${info.span.wingspan} ${mbLine}`);
  } catch (e) {
    console.log(`[fail] ${type}: ${e.message}`);
    results.push({ type, family, ok: false, error: e.message });
  }
}

const manifest = path.join(WORK, 'near-models.json');
let prev = {};
try { prev = JSON.parse(fs.readFileSync(manifest, 'utf8')); } catch { /* 首次运行 */ }
const merged = Array.isArray(prev) ? prev : [];
for (const r of results) {
  const i = merged.findIndex((x) => x.type === r.type);
  if (i >= 0) merged[i] = r; else merged.push(r);
}
fs.writeFileSync(manifest, JSON.stringify(merged, null, 2));
console.log(`--- 汇总 ${merged.filter((x) => x.ok).length} 成功 / ${merged.filter((x) => !x.ok).length} 失败 -> ${manifest}`);

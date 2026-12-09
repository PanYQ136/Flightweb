/**
 * 全量航司配色：把 FSLTL-Liveries 里**每一个航司**的代表涂装取成配色，
 * 让 2907 套涂装里的任意一家在跟随态都能出正确颜色，而不是落到白模。
 *
 * 流程：ZIP 里按 base 航司码挑一套代表涂装 → 解压主贴图 → texconv 缩到 512² →
 * 取色 → 合并进 liveryPalette.js（已有 92 家人工校准值优先保留）。
 *
 * 用法：node tools/build-livery-palette-full.mjs [--limit N] [--merge-only]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { unzipPrefix } from './zip-prefix.mjs';

const ZIP = 'D:/FlightWeb/FSLTL-Liveries/Liveries-1.7.0.zip';
const WORK = 'D:/System/文档/Doubao/fsltl/work/palette-full';
const PNG_DIR = path.join(WORK, 'png');
const TMP = path.join(WORK, 'tmp');
const OUT_JSON = path.join(WORK, 'palette-full.json');
const TEXCONV = 'D:/App/DirectXTex/texconv.exe';

const TYPES = [
  'A20N','A21N','A306','A30B','A319','A320','A321','A332','A333','A343','A346','A359','A388',
  'AT45','AT46','AT75','AT76','B733','B734','B737','B738','B739','B744','B748','B763','B772',
  'B77L','B77W','B788','B789','B78X','BCS1','BCS3','CRJ7','CRJX','DH8C','DH8D','DHC6','E170',
  'E190','E290','E75L','LJ25','MD11F','P28A','SF34','SU95',
];
// 代表涂装优先用这些机型：贴图清晰、机身比例标准
const PREF = ['B738','A320','A321','A319','A20N','B737','B739','B789','B788','A21N'];

const args = process.argv.slice(2);
const limit = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) : 0;
const mergeOnly = args.includes('--merge-only');

fs.mkdirSync(PNG_DIR, { recursive: true });

/* ---------------- 1. 枚举目录，按 base 航司挑代表 ---------------- */
function pickRepresentatives() {
  const all = unzipPrefix(ZIP, '', null, { list: true });
  const dirs = new Set();
  for (const e of all) {
    const d = e.name.split('/')[0];
    if (d.startsWith('FSLTL_')) dirs.add(d);
  }
  const score = (type) => {
    const i = PREF.indexOf(type);
    return i < 0 ? 99 : i;
  };
  const pick = new Map();
  for (const d of dirs) {
    const body = d.slice(6);
    const type = TYPES.find((t) => body.startsWith(`${t}_`));
    if (!type) continue;
    const code = body.slice(type.length + 1);
    if (!code) continue;
    const base = code.split('_')[0];
    const cur = pick.get(base);
    // 同一基础航司有多个变体时，取机型优先级最高的一套；同机型取码最短（基础涂装优先于 _NC/_VA）
    const cand = { dir: d, type, code, base, s: score(type), l: code.length };
    if (!cur || cand.s < cur.s || (cand.s === cur.s && cand.l < cur.l)) pick.set(base, cand);
  }
  return pick;
}

/* ---------------- 2. 逐套取图 ---------------- */
function grabPng(base, dir) {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const files = unzipPrefix(ZIP, `${dir}/`, TMP, {});
  const dds = files.find((f) => /\.dds$/i.test(f.name));
  if (!dds) return false;
  const abs = path.join(TMP, dds.name.split('/').slice(1).join(path.sep));
  const before = new Set(fs.readdirSync(PNG_DIR));
  execFileSync(TEXCONV, ['-nologo', '-ft', 'png', '-w', '512', '-h', '512', '-o', PNG_DIR, abs], {
    stdio: 'ignore',
  });
  const after = fs.readdirSync(PNG_DIR).filter((f) => !before.has(f));
  if (!after.length) return false;
  const produced = path.join(PNG_DIR, after[0]);
  fs.renameSync(produced, path.join(PNG_DIR, `${base}.png`));
  fs.rmSync(TMP, { recursive: true, force: true });
  return true;
}

/* ---------------- 3. 取色（与 B789 同一套算法） ---------------- */
async function colorOf(base) {
  const f = path.join(PNG_DIR, `${base}.png`);
  const { data, info } = await sharp(f).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, C = info.channels;
  const hist = new Map();
  const colorHist = new Map();
  const bodyHist = new Map();
  const key = (r, g, b) => `${r >> 4}_${g >> 4}_${b >> 4}`;
  const unkey = (k) => k.split('_').map((v) => (Number(v) << 4) + 8);

  // 机身底色只看顶部 34%（图集上半是机身筒体）；主色（垂尾/腰线）必须全图找，
  // 因为不同机型的图集把尾翼排在下方，只看顶部会漏掉红尾/蓝尾（ACA 就踩过）。
  const yMax = Math.floor(H * 0.34);
  let colorPixels = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * C;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sat = mx === 0 ? 0 : (mx - mn) / mx;
      const k = key(r, g, b);
      if (y < yMax) {
        hist.set(k, (hist.get(k) || 0) + 1);
        if (sat < 0.12) bodyHist.set(k, (bodyHist.get(k) || 0) + 1);
      }
      if (sat > 0.3 && mx > 30) { colorHist.set(k, (colorHist.get(k) || 0) + 1); colorPixels++; }
    }
  }
  const total = yMax * W;
  const colorTotal = Math.max(1, colorPixels);
  const rank = (h, n) => [...h.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  const top = (h, minFrac) => {
    const arr = rank(h, 1);
    if (!arr.length) return null;
    if (arr[0][1] / (h === colorHist ? colorTotal : total) < minFrac) return null;
    return unkey(arr[0][0]);
  };

  const accent = top(colorHist, 0.008);
  const bodyRaw = top(bodyHist, 0.05);
  const body = bodyRaw && Math.min(...bodyRaw) < 200 ? bodyRaw : [246, 248, 251];
  const band = accent || [120, 128, 140];
  const accent2raw = rank(colorHist, 2)[1];
  let flower = band.map((v) => Math.max(0, Math.round(v * 0.75)));
  if (accent2raw) {
    const c2 = unkey(accent2raw[0]);
    const d = Math.hypot(c2[0] - band[0], c2[1] - band[1], c2[2] - band[2]);
    if (d > 70) flower = c2;
  }
  // 版式判定用「主色占全图比例」，不是占彩色像素比例（后者天然偏大，会全判 wide）。
  const accentFrac = +((rank(colorHist, 1)[0]?.[1] || 0) / (W * H)).toFixed(4);
  return {
    body,
    belly: body.map((v) => Math.max(0, Math.round(v - 28))),
    band,
    tail: band,
    flower,
    style: accentFrac > 0.06 ? 'wide' : 'line',
    accentFrac,
  };
}

/* ---------------- 4. 合并写回 ---------------- */
/** 已经人工校准过的航司（787 那 92 家）必须原样保留，自动取色不得覆盖。 */
function preserveExisting(out) {
  const P = 'D:/FlightWeb/flight-web/src/layers/flights/assets/liveryPalette.js';
  if (!fs.existsSync(P)) return 0;
  const src = fs.readFileSync(P, 'utf8');
  const re = /^\s{2}([A-Z0-9_]+):\s*\{\s*body:\s*\[([\d,]+)\],\s*tail:\s*\[([\d,]+)\],\s*accent:\s*\[([\d,]+)\],\s*neutral:\s*\[([\d,]+)\],\s*glass:\s*\[([\d,]+)\],\s*style:\s*'(\w+)'\s*\},/gm;
  const arr = (s) => s.split(',').map(Number);
  let n = 0;
  for (const m of src.matchAll(re)) {
    out[m[1]] = {
      body: arr(m[2]), tail: arr(m[3]), accent: arr(m[4]), band: arr(m[4]),
      neutral: arr(m[5]), glass: arr(m[6]), style: m[7],
    };
    n++;
  }
  return n;
}

function writePalette(out) {
  const entries = Object.keys(out).sort().map((code) => {
    const p = out[code];
    const t = (a) => `[${a.join(',')}]`;
    return `  ${code}: { body: ${t(p.body)}, tail: ${t(p.tail)}, accent: ${t(p.band)}, neutral: [232,235,240], glass: [32,44,60], style: '${p.style}' },`;
  });
  const src = `/**
 * 航司配色表（自动生成，勿手改）—— 由 tools/build-livery-palette-full.mjs 从
 * FSLTL-Liveries 每一家的主贴图取色生成。近景 CustomShader 按本表给分区着色。
 *
 * 覆盖：FSLTL-Liveries 1.7.0 全量航司（不再只覆盖 787 那 92 家）。
 * style: wide = 机腹大面积色块（南航式）；line = 白身细腰线（国航/东航式）
 */
export const LIVERY_PALETTE = Object.freeze({
${entries.join('\n')}
});

/** 兜底：没有任何配色信息时的中性白模，绝不跨模块借远景涂装。 */
export const DEFAULT_PALETTE = Object.freeze({
  body: [246, 248, 251],
  tail: [120, 128, 140],
  accent: [120, 128, 140],
  neutral: [232, 235, 240],
  glass: [32, 44, 60],
  style: 'line',
});

/** 航司码 → 配色；支持 _VA/_NC/_VTSM/_100 这类变体后缀逐级回退。 */
export function paletteFor(airline) {
  const code = String(airline || '').toUpperCase();
  if (!code) return null;
  if (LIVERY_PALETTE[code]) return LIVERY_PALETTE[code];
  const base = code.split('_')[0];
  if (LIVERY_PALETTE[base]) return LIVERY_PALETTE[base];
  const hit = Object.keys(LIVERY_PALETTE).find((k) => k.split('_')[0] === base);
  return hit ? LIVERY_PALETTE[hit] : null;
}

/** 已覆盖航司数（体检/自检用）。 */
export function paletteCount() {
  return Object.keys(LIVERY_PALETTE).length;
}
`;
  fs.writeFileSync('D:/FlightWeb/flight-web/src/layers/flights/assets/liveryPalette.js', src);
}

/* ---------------- main ---------------- */
const pick = pickRepresentatives();
const bases = [...pick.keys()].sort();
console.log(`代表涂装：${bases.length} 家`);

if (!mergeOnly) {
  const targets = limit ? bases.slice(0, limit) : bases;
  let ok = 0, fail = 0;
  for (const base of targets) {
    const dest = path.join(PNG_DIR, `${base}.png`);
    if (fs.existsSync(dest)) { ok++; continue; }
    try {
      if (grabPng(base, pick.get(base).dir)) ok++;
      else { fail++; console.log(`[miss] ${base} ${pick.get(base).dir}`); }
    } catch (e) {
      fail++;
      console.log(`[fail] ${base} ${pick.get(base).dir} ${String(e).slice(0, 80)}`);
    }
    if ((ok + fail) % 25 === 0) console.log(`... ${ok + fail}/${targets.length}`);
  }
  console.log(`取图完成 ok=${ok} fail=${fail}`);
}

const out = {};
for (const base of bases) {
  if (!fs.existsSync(path.join(PNG_DIR, `${base}.png`))) continue;
  try { out[base] = await colorOf(base); } catch { /* 跳过坏图 */ }
}
fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 1));
const n = Object.keys(out).length;
console.log(`取色完成 ${n} 家 → ${OUT_JSON}`);
if (n >= 300) {
  const kept = preserveExisting(out);
  writePalette(out);
  console.log(`已写入 liveryPalette.js（保留人工校准 ${kept} 家，总计 ${Object.keys(out).length} 家）`);
} else {
  console.log('样本不足 300，仅写 JSON，不动 liveryPalette.js');
}

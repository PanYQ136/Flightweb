/**
 * extract-livery-palette.mjs —— 从 FSLTL 涂装图集（已缩放 PNG）里提取航司主色，
 * 供 paint-near-livery.mjs 做顶点色喷绘。
 *
 * 思路：图集上半部（y 0~0.32）固定是机身侧视带，白底 + 品牌腰线/尾翼图案，
 * 因此在该区域做颜色量化，取「非白且占比最高」的彩色为主色，第二名为点缀色。
 *
 * 用法：node tools/extract-livery-palette.mjs <pngDir> <outJson>
 */
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const [pngDir, outJson, overridePath] = process.argv.slice(2);
const overrides = overridePath && fs.existsSync(overridePath)
  ? JSON.parse(fs.readFileSync(overridePath, 'utf8'))
  : {};
if (!pngDir || !outJson) {
  console.error('usage: node tools/extract-livery-palette.mjs <pngDir> <outJson>');
  process.exit(1);
}

const files = fs.readdirSync(pngDir).filter((f) => /\.png$/i.test(f)).sort();
const out = {};

const key = (r, g, b) => `${r >> 4}_${g >> 4}_${b >> 4}`;
const unkey = (k) => k.split('_').map((v) => (Number(v) << 4) + 8);

for (const f of files) {
  const code = path.basename(f, path.extname(f));
  const img = sharp(path.join(pngDir, f)).ensureAlpha();
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, C = info.channels;

  const hist = new Map();      // 顶部带：全部颜色
  const colorHist = new Map(); // 顶部带：非白彩色
  const bodyHist = new Map();

  const yMax = Math.floor(H * 0.34);
  for (let y = 0; y < yMax; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * C;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sat = mx === 0 ? 0 : (mx - mn) / mx;
      const k = key(r, g, b);
      hist.set(k, (hist.get(k) || 0) + 1);
      if (sat < 0.12) bodyHist.set(k, (bodyHist.get(k) || 0) + 1);
      if (sat > 0.30 && mx > 30) colorHist.set(k, (colorHist.get(k) || 0) + 1);
    }
  }

  const total = yMax * W;
  const top = (h, minFrac) => {
    const arr = [...h.entries()].sort((a, b) => b[1] - a[1]);
    if (!arr.length) return null;
    if (arr[0][1] / total < minFrac) return null;
    return unkey(arr[0][0]);
  };
  const rank = (h, n) => [...h.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

  const accent = top(colorHist, 0.008);
  const accent2raw = rank(colorHist, 2)[1];
  const bodyRaw = top(bodyHist, 0.05);

  // 机身底色：偏白就固定白（涂装图集底色普遍是白/浅灰）
  const body = bodyRaw && Math.min(...bodyRaw) < 200 ? bodyRaw : [246, 248, 251];
  const band = accent || [120, 128, 140];

  // 点缀色（如南航木棉红）：与主色差异足够大才采用，否则用主色压暗
  let flower = band.map((v) => Math.max(0, Math.round(v * 0.75)));
  if (accent2raw) {
    const c2 = unkey(accent2raw[0]);
    const d = Math.hypot(c2[0] - band[0], c2[1] - band[1], c2[2] - band[2]);
    if (d > 70) flower = c2;
  }

  const belly = body.map((v) => Math.max(0, Math.round(v - 28)));
  const accentFrac = +((rank(colorHist, 1)[0]?.[1] || 0) / total).toFixed(4);
  const ov = overrides[code];
  if (ov) {
    out[code] = {
      body, belly, band: ov.band, tail: ov.band, flower: ov.flower || flower,
      style: ov.style || (accentFrac > 0.12 ? 'wide' : 'line'),
      source: 'override',
      accentFrac,
    };
    continue;
  }
  out[code] = {
    body, belly, band, tail: band, flower,
    // 版式：主色在机身带占比大 → 南航式大色块；否则国航/东航式细腰线
    style: accentFrac > 0.12 ? 'wide' : 'line',
    coverage: +(colorHist.size / total).toFixed(4),
    accentFrac,
  };
}

fs.writeFileSync(outJson, JSON.stringify(out, null, 1));
console.log(JSON.stringify({ out: outJson, liveries: Object.keys(out).length }));

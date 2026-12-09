/**
 * build-livery-palette.mjs —— 把涂装取色结果（palette.json）转成运行时可用的 JS 配色表。
 *
 * 源：D:\System\文档\Doubao\fsltl\livery-work\set\palette.json（extract-livery-palette.mjs 产出）
 * 出：src/layers/flights/assets/liveryPalette.js
 *
 * 只保留 shader 需要的 5 个颜色 + 版式（wide/line），sRGB 0-255。
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = process.argv[2] || 'D:\\System\\文档\\Doubao\\fsltl\\livery-work\\set\\palette.json';
const OUT = process.argv[3] || 'D:\\FlightWeb\\flight-web\\src\\layers\\flights\\assets\\liveryPalette.js';

const raw = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const DEF = {
  body: [246, 248, 251],
  tail: [140, 148, 158],
  accent: [140, 148, 158],
  neutral: [232, 235, 240],
  glass: [32, 44, 60],
};

const clamp = (v) => (Array.isArray(v) && v.length >= 3 ? v.slice(0, 3).map((x) => Math.max(0, Math.min(255, Math.round(x)))) : null);
const rows = [];
for (const [code, p] of Object.entries(raw)) {
  if (!code || code === 'undefined') continue;
  const body = clamp(p.body) || DEF.body;
  const tail = clamp(p.tail) || DEF.tail;
  const accent = clamp(p.band) || tail;
  const neutral = clamp(p.wing) || DEF.neutral;
  const glass = clamp(p.glass) || DEF.glass;
  const style = p.style === 'line' ? 'line' : 'wide';
  rows.push([code.toUpperCase(), { body, tail, accent, neutral, glass, style }]);
}
rows.sort((a, b) => a[0].localeCompare(b[0]));

const lines = rows.map(([code, c]) =>
  `  ${code}: { body: [${c.body}], tail: [${c.tail}], accent: [${c.accent}], neutral: [${c.neutral}], glass: [${c.glass}], style: '${c.style}' },`);

const text = `/**
 * 航司配色表（自动生成，勿手改）—— 由 tools/build-livery-palette.mjs 从
 * FSLTL-Liveries 图集取色结果生成。近景 CustomShader 按本表给分区着色。
 *
 * style: wide = 机腹大面积色块（南航式）；line = 白身细腰线（国航/东航式）
 */
export const LIVERY_PALETTE = Object.freeze({
${lines.join('\n')}
});

/** 无航司 / 未收录时的出厂白。 */
export const DEFAULT_PALETTE = Object.freeze({
  body: [${DEF.body}],
  tail: [${DEF.tail}],
  accent: [${DEF.accent}],
  neutral: [${DEF.neutral}],
  glass: [${DEF.glass}],
  style: 'wide',
});

const norm = (code) => String(code || '').toUpperCase();

/** 航司码 → 配色；支持 _VA/_NC 之类变体后缀回退到基础码。 */
export function paletteFor(code) {
  const key = norm(code);
  if (!key) return DEFAULT_PALETTE;
  if (LIVERY_PALETTE[key]) return LIVERY_PALETTE[key];
  const base = key.split('_')[0];
  if (LIVERY_PALETTE[base]) return LIVERY_PALETTE[base];
  const hit = Object.keys(LIVERY_PALETTE).find((k) => k.split('_')[0] === base);
  return hit ? LIVERY_PALETTE[hit] : DEFAULT_PALETTE;
}

export function paletteCount() {
  return Object.keys(LIVERY_PALETTE).length;
}
`;

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, text);
console.log(JSON.stringify({ out: OUT, codes: rows.length, kb: +(fs.statSync(OUT).size / 1024).toFixed(1) }, null, 1));

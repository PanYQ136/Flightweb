/**
 * 生成 1° EGM96 大地水准面网格（NGA 数据，经 MIT 许可的 egm96-universal 采样）。
 *
 * 原 `egm96-universal` 把 15′ 全球网格（2.77 MB）打进单个动态 chunk；
 * 高程只用于相机/实体的 MSL↔WGS84 换算，海平面读数 1 m 级误差足够，
 * 因此降采样到 1°（181×360，约 130 KB 二进制）以缩小弱网下载。
 *
 * 用法：node tools/build-geoid-grid.mjs
 * 输出：src/geo/egm96-1deg.js（提交；含 base64 int16 BE，单位 cm）
 *
 * 数据来源：NGA EGM96 15′ grid，egm96-universal v1.1.1（MIT）。
 * 生成算法：逐格 meanSeaLevel() 双线性采样，四舍五入到 cm，clamp int16。
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { meanSeaLevel } from 'egm96-universal';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'src', 'geo', 'egm96-1deg.js');
const ROWS = 181; // 90N .. 90S inclusive
const COLS = 360; // 180W .. 179E
const values = new Int16Array(ROWS * COLS);
let min = Infinity;
let max = -Infinity;
for (let row = 0; row < ROWS; row++) {
  const lat = 90 - row;
  for (let col = 0; col < COLS; col++) {
    const lon = -180 + col;
    const v = Math.round(meanSeaLevel(lat, lon) * 100);
    const clamped = Math.max(-32768, Math.min(32767, v));
    values[row * COLS + col] = clamped;
    if (clamped < min) min = clamped;
    if (clamped > max) max = clamped;
  }
}
const bytes = Buffer.alloc(values.length * 2);
for (let i = 0; i < values.length; i++) bytes.writeInt16BE(values[i], i * 2);
const body = `/**
 * 生成文件，请勿手改。运行 node tools/build-geoid-grid.mjs 重新生成。
 *
 * EGM96 1° 网格：181 行（90N→90S）× 360 列（180W→179E），int16 BE，单位 cm。
 * 来源：NGA EGM96 15′ grid，经 egm96-universal v1.1.1（MIT）双线性采样。
 */
export const EGM96_1DEG = Object.freeze({
  rows: ${ROWS},
  cols: ${COLS},
  intervalDeg: 1,
  data: '${bytes.toString('base64')}',
});
`;
writeFileSync(OUT, body);
console.log(
  `wrote ${path.relative(ROOT, OUT)} (${bytes.length} bytes, range ${min / 100}..${max / 100} m)`,
);

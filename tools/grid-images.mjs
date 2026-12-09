/** 把一批等尺寸截图拼成网格，方便一次看完所有机型是否有残留几何/配色错位。 */
import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';

const [outFile, colsArg, ...files] = process.argv.slice(2);
const cols = Number(colsArg) || 4;
const CELL_W = 480;
const CELL_H = 207;
const rows = Math.ceil(files.length / cols);

const canvas = sharp({
  create: {
    width: CELL_W * cols,
    height: CELL_H * rows,
    channels: 3,
    background: { r: 16, g: 20, b: 26 },
  },
});

const composites = [];
for (let i = 0; i < files.length; i++) {
  const f = files[i];
  if (!fs.existsSync(f)) continue;
  const buf = await sharp(f).resize(CELL_W, CELL_H, { fit: 'inside' }).toBuffer();
  composites.push({
    input: buf,
    left: (i % cols) * CELL_W,
    top: Math.floor(i / cols) * CELL_H,
  });
}
await canvas.composite(composites).png().toFile(outFile);
console.log(`${files.length} 张 → ${outFile} (${cols}x${rows})`);

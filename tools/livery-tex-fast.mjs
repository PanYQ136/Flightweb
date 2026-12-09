// livery-tex-fast.mjs -- pure-JS DDS(BC1/BC3) to PNG, no texconv, no temp files.
// usage: node tools/livery-tex-fast.mjs [size] [shard k/n] [limit]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ZIP = 'D:/FlightWeb/FSLTL-Liveries/Liveries-1.7.0.zip';
const TEXDIR = process.env.TEXDIR || 'D:/FlightWeb/flight-web/public/models/fsltl/tex';
const SIZE = Number(process.argv[2] || 1024);
const SHARD = process.argv[3] || '';
const LIMIT = Number(process.argv[4] || 0);
fs.mkdirSync(TEXDIR, { recursive: true });

function u64(b, o) { return b.readUInt32LE(o + 4) * 0x100000000 + b.readUInt32LE(o); }
const fd = fs.openSync(ZIP, 'r');
const fileSize = fs.fstatSync(fd).size;
const tailLen = Math.min(fileSize, 22 + 65535 + 64);
const tail = Buffer.alloc(tailLen);
fs.readSync(fd, tail, 0, tailLen, fileSize - tailLen);
let eocd = -1;
for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
if (eocd < 0) throw new Error('EOCD not found');
let cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
{
  const loc = eocd - 20;
  if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
    const z = u64(tail, loc + 8), h = Buffer.alloc(56);
    fs.readSync(fd, h, 0, 56, z);
    cdSize = u64(h, 40); cdOffset = u64(h, 48);
  }
}
const cd = Buffer.alloc(cdSize);
fs.readSync(fd, cd, 0, cdSize, cdOffset);

const map = new Map();
{
  let off = 0;
  while (off + 46 <= cd.length) {
    if (cd.readUInt32LE(off) !== 0x02014b50) break;
    const method = cd.readUInt16LE(off + 10);
    let csize = cd.readUInt32LE(off + 20), usize = cd.readUInt32LE(off + 24);
    const nl = cd.readUInt16LE(off + 28), el = cd.readUInt16LE(off + 30), cl = cd.readUInt16LE(off + 32);
    let lho = cd.readUInt32LE(off + 42);
    const name = cd.subarray(off + 46, off + 46 + nl).toString('utf8');
    const extra = cd.subarray(off + 46 + nl, off + 46 + nl + el);
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) {
      let e = 0;
      while (e + 4 <= extra.length) {
        const id = extra.readUInt16LE(e), len = extra.readUInt16LE(e + 2);
        if (id === 1) {
          let p = e + 4;
          if (usize === 0xffffffff) { usize = u64(extra, p); p += 8; }
          if (csize === 0xffffffff) { csize = u64(extra, p); p += 8; }
          if (lho === 0xffffffff) { lho = u64(extra, p); p += 8; }
          break;
        }
        e += 4 + len;
      }
    }
    off += 46 + nl + el + cl;
    const m = name.match(/^FSLTL_([A-Za-z0-9]+)_([A-Za-z0-9_]+)\/texture\.[^/]+\/([^/]+\.dds)$/i);
    if (!m) continue;
    if (!/_T\./i.test(m[3])) continue;
    const key = m[1].toUpperCase() + '_' + m[2].toUpperCase();
    const cur = map.get(key);
    if (!cur || m[3].length < cur.dds.length) map.set(key, { type: m[1].toUpperCase(), code: m[2].toUpperCase(), dds: m[3], lho, csize, method });
  }
}
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePNG(rgba, w, h) {
  const stride = w * 4 + 1;
  const raw = Buffer.allocUnsafe(stride * h);
  for (let y = 0; y < h; y++) { raw[y * stride] = 0; rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const R5 = new Uint8Array(32), G6 = new Uint8Array(64);
for (let i = 0; i < 32; i++) R5[i] = (i * 255 / 31) | 0;
for (let i = 0; i < 64; i++) G6[i] = (i * 255 / 63) | 0;

function bc1Block(src, o, out, force4) {
  const c0 = src.readUInt16LE(o), c1 = src.readUInt16LE(o + 2);
  const r0 = R5[(c0 >> 11) & 31], g0 = G6[(c0 >> 5) & 63], b0 = R5[c0 & 31];
  const r1 = R5[(c1 >> 11) & 31], g1 = G6[(c1 >> 5) & 63], b1 = R5[c1 & 31];
  const p = [r0, g0, b0, r1, g1, b1, 0, 0, 0, 0, 0, 0];
  if (force4 || c0 > c1) {
    p[6] = (2 * r0 + r1) / 3; p[7] = (2 * g0 + g1) / 3; p[8] = (2 * b0 + b1) / 3;
    p[9] = (r0 + 2 * r1) / 3; p[10] = (g0 + 2 * g1) / 3; p[11] = (b0 + 2 * b1) / 3;
  } else {
    p[6] = (r0 + r1) / 2; p[7] = (g0 + g1) / 2; p[8] = (b0 + b1) / 2;
    p[9] = 0; p[10] = 0; p[11] = 0;
  }
  const bits = src.readUInt32LE(o + 4);
  for (let i = 0; i < 16; i++) {
    const k = ((bits >> (2 * i)) & 3) * 3;
    out[i * 3] = p[k]; out[i * 3 + 1] = p[k + 1]; out[i * 3 + 2] = p[k + 2];
  }
}

function bc4Block(src, o, out) {
  const a0 = src[o], a1 = src[o + 1];
  const p = new Array(8);
  p[0] = a0; p[1] = a1;
  if (a0 > a1) {
    for (let i = 2; i < 8; i++) p[i] = ((8 - i) * a0 + (i - 1) * a1) / 7;
  } else {
    for (let i = 2; i < 6; i++) p[i] = ((6 - i) * a0 + (i - 1) * a1) / 5;
    p[6] = 0; p[7] = 255;
  }
  let bits = 0;
  for (let i = 0; i < 6; i++) bits += src[o + 2 + i] * Math.pow(2, 8 * i);
  for (let i = 0; i < 16; i++) out[i] = p[Math.floor(bits / Math.pow(2, 3 * i)) & 7];
}

function decodeDDS(buf, dst) {
  const height = buf.readUInt32LE(12), width = buf.readUInt32LE(16);
  const fourCC = buf.subarray(84, 88).toString('latin1');
  let dataOff = 128, isBC1, isBC3;
  if (fourCC === 'DX10') {
    dataOff = 148;
    const dxgi = buf.readUInt32LE(128);
    isBC1 = dxgi === 70 || dxgi === 71 || dxgi === 72;
    isBC3 = dxgi === 76 || dxgi === 77 || dxgi === 78;
  } else {
    isBC1 = fourCC === 'DXT1';
    isBC3 = fourCC === 'DXT5';
  }
  if (!isBC1 && !isBC3) throw new Error('unsupported fourCC=' + fourCC);
  const bw = width >> 2, bh = height >> 2;
  const bsz = isBC3 ? 16 : 8;
  const out = Buffer.allocUnsafe(dst * dst * 4);
  const rgb = new Float32Array(48);
  const alp = new Float32Array(16);
  if (width === dst * 4 && height === dst * 4) {
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const o = dataOff + (by * bw + bx) * bsz;
        if (isBC3) { bc4Block(buf, o, alp); bc1Block(buf, o + 8, rgb, true); }
        else bc1Block(buf, o, rgb, false);
        let r = 0, g = 0, b = 0, a = 0;
        for (let i = 0; i < 16; i++) { r += rgb[i * 3]; g += rgb[i * 3 + 1]; b += rgb[i * 3 + 2]; }
        r /= 16; g /= 16; b /= 16;
        if (isBC3) { for (let i = 0; i < 16; i++) a += alp[i]; a /= 16; } else a = 255;
        const di = (by * dst + bx) * 4;
        out[di] = r; out[di + 1] = g; out[di + 2] = b; out[di + 3] = a;
      }
    }
    return out;
  }
  const full = Buffer.allocUnsafe(width * height * 4);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const o = dataOff + (by * bw + bx) * bsz;
      if (isBC3) { bc4Block(buf, o, alp); bc1Block(buf, o + 8, rgb, true); }
      else bc1Block(buf, o, rgb, false);
      for (let py = 0; py < 4; py++) for (let px = 0; px < 4; px++) {
        const i = py * 4 + px;
        const di = ((by * 4 + py) * width + bx * 4 + px) * 4;
        full[di] = rgb[i * 3]; full[di + 1] = rgb[i * 3 + 1]; full[di + 2] = rgb[i * 3 + 2];
        full[di + 3] = isBC3 ? alp[i] : 255;
      }
    }
  }
  const sx = width / dst, sy = height / dst;
  for (let y = 0; y < dst; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < dst; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1 && yy < height; yy++) for (let xx = x0; xx < x1 && xx < width; xx++) {
        const si = (yy * width + xx) * 4;
        r += full[si]; g += full[si + 1]; b += full[si + 2]; a += full[si + 3]; n++;
      }
      const di = (y * dst + x) * 4;
      out[di] = r / n; out[di + 1] = g / n; out[di + 2] = b / n; out[di + 3] = a / n;
    }
  }
  return out;
}
let list = [...map.values()].sort((a, b) => (a.type + a.code).localeCompare(b.type + b.code));
if (process.env.ONLY) { const only = process.env.ONLY.split(','); list = list.filter(x => only.includes(x.type + '_' + x.code)); }
if (SHARD) { const [k, n] = SHARD.split('/').map(Number); list = list.filter((_, i) => i % n === k); }
if (LIMIT) list = list.slice(0, LIMIT);
console.log('sets:', map.size, 'shard:', SHARD || '-', 'list:', list.length, 'size:', SIZE);

let ok = 0, skip = 0, fail = 0;
const t0 = Date.now();
for (let i = 0; i < list.length; i++) {
  const s = list[i];
  const outPath = path.join(TEXDIR, s.type.toLowerCase() + '_' + s.code + '.png');
  if (fs.existsSync(outPath)) { skip++; continue; }
  try {
    const lh = Buffer.alloc(30);
    fs.readSync(fd, lh, 0, 30, s.lho);
    const ds = s.lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const comp = Buffer.allocUnsafe(s.csize);
    fs.readSync(fd, comp, 0, s.csize, ds);
    const dds = s.method === 0 ? comp : zlib.inflateRawSync(comp);
    const out = decodeDDS(dds, SIZE);
    fs.writeFileSync(outPath, encodePNG(out, SIZE, SIZE));
    ok++;
  } catch (e) {
    fail++;
    if (fail <= 8) console.log('FAIL', s.type, s.code, String(e.message || e).slice(0, 100));
  }
  if ((i + 1) % 50 === 0) {
    const el = (Date.now() - t0) / 1000;
    const per = el / (i + 1);
    console.log('[' + (i + 1) + '/' + list.length + '] ok=' + ok + ' skip=' + skip + ' fail=' + fail + ' ' + per.toFixed(2) + 's/each eta=' + Math.round(per * (list.length - i - 1) / 60) + 'min');
  }
}
fs.closeSync(fd);
console.log('DONE ok=' + ok + ' skip=' + skip + ' fail=' + fail + ' total=' + list.length + ' ' + Math.round((Date.now() - t0) / 60000) + 'min');
/**
 * zip-prefix.mjs —— 只读 ZIP 中央目录，按前缀解压指定子目录（支持 Zip64）。
 * 用途：FSLTL 主包 9 GB、Livieres 包 9 GB，全量解压太占盘；只取需要的机型目录。
 *
 * CLI:
 *   node tools/zip-prefix.mjs <zip> <prefix> <destDir> [--list]
 * 例：
 *   node tools/zip-prefix.mjs "D:\...\FSLTL-full-1.7.0.zip" "SimObjects/Airplanes/FSLTL_A320/" "D:\...\work\A320"
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

function readUInt64(buf, off) {
  const lo = buf.readUInt32LE(off);
  const hi = buf.readUInt32LE(off + 4);
  return hi * 0x100000000 + lo;
}

/** 定位中央目录（含 Zip64） */
function centralDirectory(fd, fileSize) {
  const tailLen = Math.min(fileSize, 22 + 65535 + 64);
  const tail = Buffer.alloc(tailLen);
  fs.readSync(fd, tail, 0, tailLen, fileSize - tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('EOCD not found');
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  let count = tail.readUInt16LE(eocd + 10);

  // Zip64：EOCD 前 20 字节是 Zip64 EOCD locator
  if ((cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) && eocd >= 20) {
    const loc = eocd - 20;
    if (tail.readUInt32LE(loc) === 0x07064b50) {
      const z64Off = readUInt64(tail, loc + 8);
      const hdr = Buffer.alloc(56);
      fs.readSync(fd, hdr, 0, 56, z64Off);
      if (hdr.readUInt32LE(0) === 0x06064b50) {
        count = readUInt64(hdr, 32);
        cdSize = readUInt64(hdr, 40);
        cdOffset = readUInt64(hdr, 48);
      }
    }
  }
  const cd = Buffer.alloc(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOffset);
  return { cd, count };
}

/** 解析中央目录条目 */
function* entries(cd) {
  let off = 0;
  while (off + 46 <= cd.length) {
    if (cd.readUInt32LE(off) !== 0x02014b50) break;
    const flags = cd.readUInt16LE(off + 8);
    const method = cd.readUInt16LE(off + 10);
    let csize = cd.readUInt32LE(off + 20);
    let usize = cd.readUInt32LE(off + 24);
    const nameLen = cd.readUInt16LE(off + 28);
    const extraLen = cd.readUInt16LE(off + 30);
    const commentLen = cd.readUInt16LE(off + 32);
    let lho = cd.readUInt32LE(off + 42);
    const name = cd.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    const extra = cd.subarray(off + 46 + nameLen, off + 46 + nameLen + extraLen);
    // Zip64 extra field 0x0001：按 usize/csize/lho 顺序补
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) {
      let e = 0;
      while (e + 4 <= extra.length) {
        const id = extra.readUInt16LE(e);
        const len = extra.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let p = e + 4;
          if (usize === 0xffffffff) { usize = readUInt64(extra, p); p += 8; }
          if (csize === 0xffffffff) { csize = readUInt64(extra, p); p += 8; }
          if (lho === 0xffffffff) { lho = readUInt64(extra, p); p += 8; }
          break;
        }
        e += 4 + len;
      }
    }
    off += 46 + nameLen + extraLen + commentLen;
    yield { name, flags, method, csize, usize, lho };
  }
}

/** 解压前缀匹配的文件到 destDir（保留相对路径） */
export function unzipPrefix(zipPath, prefix, destDir, { list = false, onFile = null } = {}) {
  const fd = fs.openSync(zipPath, 'r');
  const fileSize = fs.fstatSync(fd).size;
  const { cd } = centralDirectory(fd, fileSize);
  const p = prefix.replace(/\\/g, '/');
  const out = [];
  try {
    for (const e of entries(cd)) {
      if (!e.name.startsWith(p)) continue;
      const rel = e.name.slice(p.length);
      if (!rel || rel.endsWith('/')) continue;
      if (list) { out.push({ name: e.name, size: e.usize }); continue; }
      // local header 取真实数据偏移（name/extra 长度可能与中央目录不同）
      const lh = Buffer.alloc(30);
      fs.readSync(fd, lh, 0, 30, e.lho);
      const lNameLen = lh.readUInt16LE(26);
      const lExtraLen = lh.readUInt16LE(28);
      const dataStart = e.lho + 30 + lNameLen + lExtraLen;
      const comp = Buffer.alloc(e.csize);
      fs.readSync(fd, comp, 0, e.csize, dataStart);
      const data = e.method === 0 ? comp : zlib.inflateRawSync(comp);
      const dest = path.join(destDir, rel.split('/').join(path.sep));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
      out.push({ name: e.name, size: data.length });
      if (onFile) onFile(e.name, data.length);
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [zip, prefix, dest, ...rest] = process.argv.slice(2);
  if (!zip || !prefix) {
    console.error('usage: node tools/zip-prefix.mjs <zip> <prefix> <destDir> [--list]');
    process.exit(1);
  }
  const list = rest.includes('--list');
  const r = unzipPrefix(zip, prefix, dest || '.', { list });
  console.log(JSON.stringify({ count: r.length, bytes: r.reduce((s, x) => s + x.size, 0), list: list ? r.slice(0, 20) : undefined }, null, 1));
}

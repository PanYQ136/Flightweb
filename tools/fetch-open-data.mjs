/**
 * 下载公共领域/开源的航空气象静态数据到 data/open/。
 *
 * 用法：node tools/fetch-open-data.mjs [all|airports|runways|freq|airlines|routes]
 *
 * 网络不稳时优先用本脚本重跑（Range 分段并行 + 字节数校验），
 * 而不是照抄半截 CSV。下载后运行 node tools/build-open-data.mjs 转 JSON。
 */
import { writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'open');
const SOURCES = {
  airports: {
    url: 'https://davidmegginson.github.io/ourairports-data/airports.csv',
    file: 'ourairports-airports.csv',
    expect: 12_762_645,
  },
  runways: {
    url: 'https://davidmegginson.github.io/ourairports-data/runways.csv',
    file: 'ourairports-runways.csv',
    // CDN 曾对无 expect 的 HEAD 返回过期短内容（1.32MB）；固定正确长度。
    expect: 3_975_764,
  },
  freq: {
    url: 'https://davidmegginson.github.io/ourairports-data/airport-frequencies.csv',
    file: 'ourairports-freq.csv',
    expect: 0,
  },
  airlines: {
    url: 'https://raw.githubusercontent.com/jpatokal/openflights/master/data/airlines.dat',
    file: 'openflights-airlines.dat',
    expect: 0,
  },
  routes: {
    url: 'https://raw.githubusercontent.com/jpatokal/openflights/master/data/routes.dat',
    file: 'openflights-routes.dat',
    expect: 0,
  },
};

const CHUNK = 2_000_000;
const RETRIES = 4;

async function getRange(url, start, end) {
  for (let i = 0; i < RETRIES; i++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 90_000);
    try {
      const res = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal: ctl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length !== end - start + 1)
        throw new Error(`short ${buf.length}/${end - start + 1}`);
      return buf;
    } catch (err) {
      clearTimeout(timer);
      if (i === RETRIES - 1) throw err;
    }
  }
}

async function download(name) {
  const src = SOURCES[name];
  const dest = path.join(OUT, src.file);
  let total = src.expect;
  if (!total) {
    const probe = await fetch(src.url, { method: 'HEAD' });
    total = Number(probe.headers.get('content-length') || 0);
    if (!total) throw new Error(`${name}: unknown content-length`);
  }
  const parts = [];
  for (let s = 0; s < total; s += CHUNK)
    parts.push([s, Math.min(s + CHUNK - 1, total - 1)]);
  const buffers = await Promise.all(
    parts.map(([s, e]) => getRange(src.url, s, e)),
  );
  const full = Buffer.concat(buffers);
  await writeFile(dest, full);
  const st = await stat(dest);
  console.log(`${name}: ${st.size}/${total} → ${src.file}`);
}

const which = process.argv[2] || 'all';
await mkdir(OUT, { recursive: true });
const names =
  which === 'all'
    ? Object.keys(SOURCES)
    : which.split(',').filter((n) => SOURCES[n]);
for (const name of names) {
  try {
    await download(name);
  } catch (err) {
    console.error(`${name}: FAILED ${err.message}`);
    process.exitCode = 1;
  }
}

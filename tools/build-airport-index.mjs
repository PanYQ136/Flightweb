/**
 * 生成机场图层/搜索用的轻量索引。
 *
 * 数据只从 src/data/generated/airportsOpen/*.json（OurAirports，公共领域）
 * 派生，筛掉无定期航班、非 large/medium 的条目，保留地图落点与搜索所需字段。
 * 全量机场库仍然按代码分片懒加载，详情卡不依赖本索引。
 *
 * 用法：node tools/build-airport-index.mjs
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SHARD_DIR = join(ROOT, 'src', 'data', 'generated', 'airportsOpen');
const OUT_FILE = join(ROOT, 'src', 'data', 'generated', 'airportIndex.json');

const TYPE_RANK = { large_airport: 0, medium_airport: 1 };
const KEEP = new Set(Object.keys(TYPE_RANK));

function cleanString(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const files = (await readdir(SHARD_DIR))
  .filter((name) => name.endsWith('.json'))
  .sort();

const airports = new Map();
for (const file of files) {
  const payload = JSON.parse(await readFile(join(SHARD_DIR, file), 'utf8'));
  for (const airport of Object.values(payload?.airports || {})) {
    if (!airport || airport.scheduled !== true) continue;
    if (!KEEP.has(airport.type)) continue;
    const icao = cleanString(airport.icao);
    const lat = finite(airport.lat);
    const lon = finite(airport.lon);
    if (!icao || lat == null || lon == null) continue;
    if (airports.has(icao)) continue;
    airports.set(icao, [
      icao,
      cleanString(airport.iata),
      cleanString(airport.name),
      cleanString(airport.municipality),
      cleanString(airport.country),
      TYPE_RANK[airport.type],
      Number(lat.toFixed(6)),
      Number(lon.toFixed(6)),
    ]);
  }
}

const rows = [...airports.values()].sort(
  (a, b) => a[5] - b[5] || a[0].localeCompare(b[0]),
);

const output = {
  source:
    'OurAirports (public domain) — scheduled large/medium subset, derived from airportsOpen/*.json',
  fields: [
    'icao',
    'iata',
    'name',
    'municipality',
    'country',
    'type',
    'lat',
    'lon',
  ],
  types: Object.keys(TYPE_RANK),
  count: rows.length,
  airports: rows,
};

await writeFile(OUT_FILE, `${JSON.stringify(output)}\n`, 'utf8');
console.log(
  `airportIndex.json: ${rows.length} airports (${(Buffer.byteLength(JSON.stringify(output)) / 1024).toFixed(0)} KiB)`,
);

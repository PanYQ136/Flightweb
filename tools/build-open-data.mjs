/**
 * 把公共领域的 OurAirports / OpenFlights 原始数据转成精简静态 JSON。
 *
 * 输入（data/open/，外部下载，不手工编辑）：
 *   ourairports-airports.csv / ourairports-runways.csv / ourairports-freq.csv
 *   openflights-airlines.dat / openflights-routes.dat
 *
 * 输出（src/data/generated/，提交）：
 *   airportsOpen.json  — ICAO/IATA → {name, nameAscii, municipality, country, lat, lon, elevFt, type, runways, wiki}
 *   openFlights.json   — 航司 icao/iata → {name, country, active}；routes 摘要（历史参考，标注陈旧）
 *
 * 设计边界（重要）：
 *  - OurAirports 只有英文数据，**没有中文名**。本产物只做 additive 增强，
 *    绝不替换 src/domain/airportNamesZh.js（R8 中文名映射，单测锁死）。
 *  - 航司表只做历史参考归档，不覆盖 airlineRegistry.js（手工策展含涂装颜色）。
 *  - CSV 可能下载不完整（网络中断）：跳过末行残片，只收字段齐全的行；
 *    输出里记录 sources 与 generatedAt，可溯源。
 */
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IN = path.join(ROOT, 'data', 'open');
const OUT = path.join(ROOT, 'src', 'data', 'generated');
mkdirSync(OUT, { recursive: true });

/** 最小 CSV 行解析：本数据集字段无内嵌换行，带引号字段支持双引号转义。 */
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function readCsv(file) {
  const full = path.join(IN, file);
  if (!existsSync(full)) return { header: [], rows: [] };
  const text = readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.length);
  if (lines.length < 2) return { header: [], rows: [] };
  const header = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    // 残行/截断行字段数不足：跳过，不把半行当有效机场。
    if (cols.length < header.length) continue;
    rows.push(cols);
  }
  return { header, rows };
}

// ── OurAirports ─────────────────────────────────────────────────────────
const airports = readCsv('ourairports-airports.csv');
const runways = readCsv('ourairports-runways.csv');
const freqs = readCsv('ourairports-freq.csv');
const col = (h) => Object.fromEntries(h.map((k, i) => [k, i]));

const aCol = col(airports.header);
const rCol = col(runways.header);
const fCol = col(freqs.header);
// 频率按 airport_ident 关联（与跑道同源）；只收有合法 MHz 的条目，
// 每条保留 type/description/frequency，最多 8 条防止个别机场膨胀。
const freqByIdent = new Map();
for (const row of freqs.rows) {
  const ident = (row[fCol.airport_ident] || '').trim().toUpperCase();
  const mhz = Number(row[fCol.frequency_mhz]);
  if (!ident || !Number.isFinite(mhz) || mhz <= 0 || mhz > 999) continue;
  const list = freqByIdent.get(ident) || [];
  if (list.length >= 8) continue;
  list.push({
    type: String(row[fCol.type] || '').trim() || null,
    description: String(row[fCol.description] || '').trim() || null,
    mhz: Math.round(mhz * 1000) / 1000,
  });
  freqByIdent.set(ident, list);
}
// 跑道表按 airport_ident（ICAO/ident 文本）关联；airport_ref 是数字 id，
// 与 airports.csv 的 ident 不同源（实测 ZBAA 用 ident 才能匹配到跑道）。
const runwayCount = new Map();
for (const row of runways.rows) {
  const ident = (row[rCol.airport_ident] || '').trim().toUpperCase();
  if (!ident) continue;
  runwayCount.set(ident, (runwayCount.get(ident) || 0) + 1);
}

const entries = [];
for (const row of airports.rows) {
  const get = (k) => (aCol[k] == null ? '' : row[aCol[k]] || '');
  const icao = get('icao_code').trim().toUpperCase();
  const iata = get('iata_code').trim().toUpperCase();
  const ident = get('ident').trim().toUpperCase();
  const lat = Number(get('latitude_deg'));
  const lon = Number(get('longitude_deg'));
  // 只有带 ICAO 或 IATA 且坐标合法的机场才入库（可辨认的机场才有 UI 价值）。
  if ((!icao && !iata) || !Number.isFinite(lat) || !Number.isFinite(lon))
    continue;
  entries.push({
    ident,
    icao: icao || null,
    iata: iata || null,
    type: get('type') || null,
    name: get('name') || null,
    municipality: get('municipality') || null,
    country: get('iso_country') || null,
    lat,
    lon,
    elevFt: Number.isFinite(Number(get('elevation_ft')))
      ? Number(get('elevation_ft'))
      : null,
    scheduled: get('scheduled_service') === 'yes',
    runways: runwayCount.get(ident) || 0,
    frequencies: freqByIdent.get(ident) || [],
  });
}

// 同一 IATA/ICAO 可能出现重复站（历史上关闭+新开），保留 scheduled 优先、其次跑道多。
const byCode = new Map();
for (const e of entries) {
  for (const key of [e.iata, e.icao].filter(Boolean)) {
    const prev = byCode.get(key);
    if (
      !prev ||
      (e.scheduled && !prev.scheduled) ||
      (e.scheduled === prev.scheduled && e.runways > prev.runways)
    )
      byCode.set(key, e);
  }
}
const airportsOut = {
  generatedAt: new Date().toISOString(),
  source:
    'OurAirports (Unlicense / public domain), davidmegginson/ourairports-data',
  note: 'English-only; Chinese names stay in src/domain/airportNamesZh.js (R8).',
  count: byCode.size,
  airports: Object.fromEntries(
    [...byCode].sort(([a], [b]) => a.localeCompare(b)),
  ),
};
const AIRPORTS_DIR = path.join(OUT, 'airportsOpen');
mkdirSync(AIRPORTS_DIR, { recursive: true });
const airportShards = new Map();
for (const [code, entry] of Object.entries(airportsOut.airports)) {
  const key = `${code[0]}${code[1] <= 'M' ? 'A' : 'B'}`;
  if (!airportShards.has(key)) airportShards.set(key, {});
  airportShards.get(key)[code] = entry;
}
for (const [key, airports] of airportShards) {
  writeFileSync(
    path.join(AIRPORTS_DIR, `${key}.json`),
    JSON.stringify({ airports }),
  );
}
// 旧单文件已由分片替代；保留会让仓库继续背 5 MB 且可能被误 import。
rmSync(path.join(OUT, 'airportsOpen.json'), { force: true });

// ── OpenFlights（历史参考）─────────────────────────────────────────────
const openFlightsOut = {
  generatedAt: new Date().toISOString(),
  source: 'OpenFlights (ODbL, attribution + share-alike) — HISTORICAL SNAPSHOT',
  warning:
    'Airline rows frozen ~2012, routes ~2014 and partial. Never used for live routing or livery; archived for reference only.',
  airlines: {},
  routesCount: 0,
};
const airlinePath = path.join(IN, 'openflights-airlines.dat');
if (existsSync(airlinePath)) {
  for (const line of readFileSync(airlinePath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const c = line.split(',');
    // id,name,alias,iata,icao,callsign,country,active
    if (c.length < 8) continue;
    const name = c[1].replace(/^"|"$/g, '');
    const iata = c[3].replace(/^"|"$/g, '').trim().toUpperCase();
    const icao = c[4].replace(/^"|"$/g, '').trim().toUpperCase();
    for (const key of [iata, icao].filter((k) => /^[A-Z0-9]{2,4}$/.test(k))) {
      if (!openFlightsOut.airlines[key]) {
        openFlightsOut.airlines[key] = {
          name,
          iata: iata || null,
          icao: icao || null,
          country: c[6].replace(/^"|"$/g, '') || null,
          active: c[7].trim() === 'Y',
        };
      }
    }
  }
}
const routesPath = path.join(IN, 'openflights-routes.dat');
if (existsSync(routesPath)) {
  openFlightsOut.routesCount = readFileSync(routesPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#')).length;
}
writeFileSync(
  path.join(OUT, 'openFlights.json'),
  JSON.stringify(openFlightsOut),
);

console.log(
  JSON.stringify({
    airports: byCode.size,
    airportsWithFreq: [...byCode.values()].filter((e) => e.frequencies.length)
      .length,
    runwayFiles: runways.rows.length,
    freqFiles: freqs.rows.length,
    airlines: Object.keys(openFlightsOut.airlines).length,
    routes: openFlightsOut.routesCount,
  }),
);

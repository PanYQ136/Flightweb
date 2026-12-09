/**
 * 涂装覆盖率体检：FSLTL-Liveries 里的每一套涂装，到底有没有对应的运行时配色。
 *
 * 只读 ZIP 中央目录（不解压 9 GB），按 `FSLTL_<TYPE>_<CODE>/` 拆机型与航司码，
 * 再和 `liveryPalette.js` 的航司表对账，输出：机型维度覆盖、航司维度覆盖、缺口清单。
 */
import fs from 'node:fs';
import { unzipPrefix } from './zip-prefix.mjs';

const ZIP = 'D:/FlightWeb/FSLTL-Liveries/Liveries-1.7.0.zip';
const PALETTE_JS = 'D:/FlightWeb/flight-web/src/layers/flights/assets/liveryPalette.js';
const OUT_JSON = 'D:/System/文档/Doubao/flight-web-fix-20261129/livery-coverage.json';

const TYPES = [
  'A20N','A21N','A306','A30B','A319','A320','A321','A332','A333','A343','A346','A359','A388',
  'AT45','AT46','AT75','AT76','B733','B734','B737','B738','B739','B744','B748','B763','B772',
  'B77L','B77W','B788','B789','B78X','BCS1','BCS3','CRJ7','CRJX','DH8C','DH8D','DHC6','E170',
  'E190','E290','E75L','LJ25','MD11F','P28A','SF34','SU95',
];

// 运行时已注册的近景机型（能出图的）
const NEAR_TYPES = ['B789','A320','B738','A20N','A321','A319'];

const paletteSrc = fs.readFileSync(PALETTE_JS, 'utf8');
const paletteCodes = new Set(
  [...paletteSrc.matchAll(/^\s{2}'?([A-Z0-9_]{2,12})'?\s*:\s*\{/gm)].map((m) => m[1]),
);

const all = unzipPrefix(ZIP, '', '.', { list: true });
const byType = new Map();   // type -> Set(code)
const codeTypes = new Map(); // code -> Set(type)
let unmatched = 0;

for (const e of all) {
  const parts = e.name.split('/');
  if (parts.length < 2) continue;
  const dir = parts[0];
  if (!dir.startsWith('FSLTL_')) continue;
  const body = dir.slice(6);
  const type = TYPES.find((t) => body.startsWith(`${t}_`));
  if (!type) { unmatched++; continue; }
  const code = body.slice(type.length + 1);
  if (!code) continue;
  if (!byType.has(type)) byType.set(type, new Set());
  byType.get(type).add(code);
  if (!codeTypes.has(code)) codeTypes.set(code, new Set());
  codeTypes.get(code).add(type);
}

const baseOf = (c) => c.split('_')[0];
const allCodes = [...codeTypes.keys()];
const baseCodes = [...new Set(allCodes.map(baseOf))].sort();
const coveredBase = baseCodes.filter((c) => paletteCodes.has(c));
const missingBase = baseCodes.filter((c) => !paletteCodes.has(c));

const setsTotal = allCodes.length;
const typeRows = [...byType.entries()]
  .sort((a, b) => b[1].size - a[1].size)
  .map(([type, codes]) => {
    const bases = [...new Set([...codes].map(baseOf))];
    const hit = bases.filter((c) => paletteCodes.has(c));
    return {
      type,
      sets: codes.size,
      airlines: bases.length,
      covered: hit.length,
      ratio: bases.length ? +(hit.length / bases.length).toFixed(3) : 0,
      nearReady: NEAR_TYPES.includes(type),
    };
  });

const report = {
  generatedAt: new Date().toISOString(),
  zipEntries: all.length,
  unmatchedDirs: unmatched,
  sets: setsTotal,
  airlinesExact: allCodes.length,
  airlinesBase: baseCodes.length,
  paletteAirlines: paletteCodes.size,
  coveredBase: coveredBase.length,
  missingBase: missingBase.length,
  coverRatio: baseCodes.length ? +(coveredBase.length / baseCodes.length).toFixed(3) : 0,
  nearTypes: NEAR_TYPES,
  typeRows,
  missingTop: missingBase.slice(0, 200),
};

fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 1));
console.log(
  JSON.stringify(
    {
      entries: all.length,
      sets: setsTotal,
      airlinesBase: baseCodes.length,
      palette: paletteCodes.size,
      covered: coveredBase.length,
      missing: missingBase.length,
      ratio: report.coverRatio,
      types: typeRows.length,
      unmatched,
    },
    null,
    1,
  ),
);
console.log('近景已上线机型的覆盖：');
for (const r of typeRows.filter((x) => x.nearReady)) {
  console.log(`  ${r.type}  套=${r.sets}  航司=${r.airlines}  有配色=${r.covered}  ${(r.ratio * 100).toFixed(1)}%`);
}
console.log(`报告：${OUT_JSON}`);

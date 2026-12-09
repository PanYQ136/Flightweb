import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAP = path.join(HERE, 'output', 'fleet-flap-capability.json');
const OUT_DIR = path.join(HERE, 'profiles', 'draft');
const BASE_DIR = process.env.FSLTL_GLB_DIR || 'D:/FlightWeb/02-成品资产/out/fsltl-baked';
const ONLY_BASE = !process.argv.includes('--all');

const cap = JSON.parse(fs.readFileSync(CAP, 'utf8'));
fs.mkdirSync(OUT_DIR, { recursive: true });

const DEFAULTS = {
  inner: { maxDeg: 30, maxTranslate: 0.10 },
  outer: { maxDeg: 25, maxTranslate: 0.12 },
  flaperon: { maxDeg: 15, maxTranslate: 0.05 },
};

function sideOf(name) {
  const n = name.toLowerCase();
  if (/\bleft\b|_left\b|left\d|^l\d|_l_|left$/.test(n)) return 'L';
  if (/\bright\b|_right\b|right\d|^r\d|_r_|right$/.test(n)) return 'R';
  return null;
}

function groupForRank(index, count) {
  if (count <= 2) return index === 0 ? 'inner' : 'outer';
  if (count <= 4) return index < 2 ? 'inner' : 'outer';
  const third = Math.ceil(count / 3);
  if (index < third) return 'inner';
  if (index < count - third) return 'outer';
  return 'flaperon';
}

function panelKey(node) {
  const side = node.side || sideOf(node.name) || 'U';
  return side;
}

const index = [];
for (const row of cap.rows) {
  if (!['eligible_profile', 'partial_manual'].includes(row.tier)) continue;
  if (ONLY_BASE && !/^FSLTL_/i.test(row.file)) continue;

  const candidates = row.flapNodes.filter((n) => n.meshCount > 0);
  if (!candidates.length) continue;

  const bySide = { L: [], R: [], U: [] };
  for (const node of candidates) {
    const side = node.side || sideOf(node.name) || 'U';
    bySide[side]?.push(node);
  }

  const panels = [];
  for (const side of ['L', 'R', 'U']) {
    const list = bySide[side];
    list.sort((a, b) => a.name.localeCompare(b.name));
    list.forEach((node, i) => {
      const group = groupForRank(i, list.length);
      const cfg = DEFAULTS[group];
      panels.push({
        node: node.name,
        group,
        side,
        maxDeg: cfg.maxDeg,
        maxTranslate: cfg.maxTranslate,
        sign: 1,
        note: side === 'U' ? '侧别需在 Blender 中按节点 x 坐标复核' : undefined,
      });
    });
  }

  const stem = path.basename(row.file, '.glb');
  const profile = {
    version: 1,
    approved: false,
    source: path.join(BASE_DIR, row.file).replace(/\\/g, '/'),
    output: path.join(BASE_DIR, `${stem}_hinged.glb`).replace(/\\/g, '/'),
    meta: path.join(BASE_DIR, `${stem}.flap-hinges.json`).replace(/\\/g, '/'),
    options: {
      hingeForward: 0.16,
      solidify: 0.07,
      bevel: 0.008,
      cutLowerOnly: true,
      buildCove: true,
      preserveUv: true,
    },
    panels,
    fairings: [],
    wingMeshes: [],
    sourceTier: row.tier,
    reviewNote: '草稿 profile：上线前需在 Blender/Cesium 验证台核对面板、侧别、铰链线和 fairing。',
  };

  const profilePath = path.join(OUT_DIR, `${stem}.profile.json`);
  fs.writeFileSync(profilePath, JSON.stringify(profile, null, 2), 'utf8');
  index.push({ profile: profilePath, source: row.file, tier: row.tier, panels: panels.length });
}

fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify(index, null, 2), 'utf8');
console.log(`profiles=${index.length}`);
for (const item of index.slice(0, 20)) console.log(item.source, 'panels=', item.panels, item.tier);
console.log('OUT', OUT_DIR);

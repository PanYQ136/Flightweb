#!/usr/bin/env node
/**
 * 全通道姿态审计（R21）。
 *
 * 与运行时 poseSafety 同口径扫描每个 FSLTL poses 文件里的所有动画、所有
 * 节点轨道，而不是只抽 flap/slat/spoiler/gear 名称：
 *   - 结构（硬门禁）：关键帧时间单调、四元数有限且单位范数、平移有限；
 *   - 映射：源节点能在对应官方 GLB 中找到（精确名或同 nodeNN 变体）；
 *   - 语义建议（advisory）：襟翼/缝翼/扰流板/起落架的行程、平移、rest/起始朝向。
 *     源 poses 的 rest 在父节点空间，成品 GLB 的节点矩阵在模型空间，二者不能
 *     直接当同一坐标系的“违规”；这些条目只作人工排查线索，不参与退出码。
 *   - 产出逐文件计数与全部明细（JSON），供运行时剔除清单比对。
 *
 * 用法：node tools/audit-all-pose-channels.mjs [--json out.json]
 * 退出码：仅结构违规或读取错误为 1；missing / advisory 只告警。
 */
import fs from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';

const ROOT = 'public/models/fsltl';
const OFFICIAL = path.join(ROOT, 'official');
const outAt = process.argv.indexOf('--json');
const outJson = outAt >= 0 ? process.argv[outAt + 1] : null;

const qAngle = (a, b) => {
  const d = Math.min(
    1,
    Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]),
  );
  return (2 * Math.acos(d) * 180) / Math.PI;
};
const rangeM = (keys) => {
  if (!Array.isArray(keys) || keys.length < 2) return 0;
  const k0 = keys[0];
  let max = 0;
  for (const k of keys) {
    max = Math.max(
      max,
      Math.hypot(
        (Number(k[1]) || 0) - (Number(k0[1]) || 0),
        (Number(k[2]) || 0) - (Number(k0[2]) || 0),
        (Number(k[3]) || 0) - (Number(k0[3]) || 0),
      ),
    );
  }
  return max;
};
const rotRange = (keys) => {
  if (!Array.isArray(keys) || keys.length < 2) return 0;
  let max = 0;
  const first = keys[0].slice(1, 5);
  for (const k of keys) max = Math.max(max, qAngle(first, k.slice(1, 5)));
  return max;
};

const groupOf = (name) => {
  const n = String(name || '');
  if (/slat/i.test(n)) return 'slats';
  if (/flap/i.test(n)) return 'flaps';
  if (/spoiler|speed.?brake/i.test(n)) return 'spoiler';
  if (/(^|[_/])gear|gear_ratio|tire_vertical/i.test(n)) return 'gear';
  return 'other';
};
const thresholds = {
  flaps: { rot: 90, rest: 10, trans: 1.2, start: 10 },
  slats: { rot: 90, rest: 15, trans: 1.2, start: 10 },
  spoiler: { rot: 90, rest: 15, trans: 0.55, start: 10 },
  gear: { rot: 240, rest: 20, trans: 4, start: null },
  other: { rot: 360, rest: 180, trans: 8, start: null },
};

const files = [];
const walk = (dir) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (ent.name.endsWith('.poses.json')) files.push(p);
  }
};
walk(ROOT);

const io = new NodeIO();
const glbCache = new Map();
async function nodeIndexFor(stem) {
  const official = path.join(OFFICIAL, `${stem.toUpperCase()}.glb`);
  if (!fs.existsSync(official)) return { error: 'missing-official-glb' };
  const key = official;
  if (glbCache.has(key)) return glbCache.get(key);
  const doc = await io.read(official);
  const names = doc
    .getRoot()
    .listNodes()
    .map((n) => n.getName() || '');
  const exact = new Map();
  const byNumber = new Map();
  const rotByExact = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const name = node.getName() || '';
    exact.set(name, name);
    rotByExact.set(name, node.getRotation());
    const m = /^node(\d+)/.exec(name);
    if (m) {
      const arr = byNumber.get(m[1]) || [];
      arr.push(name);
      byNumber.set(m[1], arr);
    }
  }
  const result = { exact, byNumber, rotByExact, count: names.length };
  glbCache.set(key, result);
  return result;
}

const reports = [];
for (const file of files) {
  const stem = path.basename(file).replace(/\.poses\.json$/, '');
  const officialStem = file.includes(
    `${path.sep}a388${path.sep}liveries${path.sep}`,
  )
    ? 'a388'
    : stem;
  const poses = JSON.parse(fs.readFileSync(file, 'utf8'));
  const glb = await nodeIndexFor(officialStem);
  if (glb.error) {
    reports.push({ file, stem, error: glb.error });
    continue;
  }
  const structural = [];
  const gate = [];
  const missing = [];
  const channels = Object.keys(poses.anims || {}).length;
  let nodeTracks = 0;
  let rotKeys = 0;
  let transKeys = 0;

  for (const [animName, def] of Object.entries(poses.anims || {})) {
    const group = groupOf(animName);
    const tmax = Number(def.tmax);
    if (!Number.isFinite(tmax) || tmax <= 0) {
      structural.push({
        anim: animName,
        node: null,
        reason: 'bad-tmax',
        value: tmax,
      });
    }
    for (const [srcName, nd] of Object.entries(def.nodes || {})) {
      const rot = nd.tracks?.rotation?.keys;
      const tr = nd.tracks?.translation?.keys;
      const sc = nd.tracks?.scale?.keys;
      if (!rot && !tr && !sc) continue;
      nodeTracks += 1;
      if (rot) rotKeys += rot.length;
      if (tr) transKeys += tr.length;

      const exact = glb.exact.has(srcName);
      const num = /^node(\d+)/.exec(srcName)?.[1];
      const numbered = num ? glb.byNumber.get(num) : null;
      if (!exact && !numbered) {
        missing.push({ anim: animName, node: srcName, reason: 'no-node' });
      }
      const found = exact ? srcName : numbered?.[0];
      // rest 以 GLB 同号节点的本地旋转为准；源 rest 是绝对 TRS。
      let restDelta = null;
      let startDelta = null;
      const restQ = nd.rest?.r;
      const glbRest = found ? glb.rotByExact.get(found) : null;
      if (Array.isArray(restQ) && restQ.length === 4) {
        const first = rot?.[0]?.slice(1, 5);
        if (first) startDelta = qAngle(first, restQ);
        if (glbRest && glbRest.length === 4) restDelta = qAngle(restQ, glbRest);
      }
      const rr = rotRange(rot);
      const tm = rangeM(tr);
      if (rot) {
        let lastT = -Infinity;
        for (const k of rot) {
          if (
            !Array.isArray(k) ||
            k.length !== 5 ||
            !k.every(Number.isFinite)
          ) {
            structural.push({
              anim: animName,
              node: srcName,
              reason: 'rot-key',
            });
            break;
          }
          if (k[0] < lastT) {
            structural.push({
              anim: animName,
              node: srcName,
              reason: 'rot-time',
            });
            break;
          }
          const n = Math.hypot(k[1], k[2], k[3], k[4]);
          if (Math.abs(n - 1) > 0.02) {
            structural.push({
              anim: animName,
              node: srcName,
              reason: 'quat-norm',
              value: +n.toFixed(4),
            });
            break;
          }
        }
      }
      if (tr) {
        for (const k of tr) {
          if (
            !Array.isArray(k) ||
            k.length !== 4 ||
            !k.every(Number.isFinite)
          ) {
            structural.push({
              anim: animName,
              node: srcName,
              reason: 'trans-key',
            });
            break;
          }
        }
      }
      const th = thresholds[group];
      const flags = [];
      if (!(rr <= th.rot)) flags.push('travel');
      if (!(tm <= th.trans)) flags.push('translate');
      if (startDelta != null && th.start != null && startDelta > th.start)
        flags.push('start');
      if (restDelta != null && restDelta > th.rest) flags.push('rest');
      if (flags.length)
        gate.push({
          anim: animName,
          node: srcName,
          group,
          find: found || null,
          rot: +rr.toFixed(1),
          trans: +tm.toFixed(2),
          start: startDelta == null ? null : +startDelta.toFixed(1),
          flags,
        });
    }
  }
  reports.push({
    file: path.relative(ROOT, file),
    stem,
    channels,
    nodeTracks,
    rotKeys,
    transKeys,
    glbNodes: glb.count,
    missing: missing.length,
    missingDetails: missing.slice(0, 16),
    structural: structural.length,
    advisory: gate.length,
    advisoryByGroup: gate.reduce((acc, v) => {
      acc[v.group] = (acc[v.group] || 0) + 1;
      return acc;
    }, {}),
    advisoryDetails: gate.slice(0, 24),
    structuralDetails: structural.slice(0, 12),
  });
}

const total = reports.reduce(
  (acc, r) => {
    acc.files += 1;
    acc.channels += r.channels || 0;
    acc.nodeTracks += r.nodeTracks || 0;
    acc.rotKeys += r.rotKeys || 0;
    acc.transKeys += r.transKeys || 0;
    acc.missing += r.missing || 0;
    acc.structural += r.structural || 0;
    acc.advisory += r.advisory || 0;
    for (const [k, v] of Object.entries(r.advisoryByGroup || {}))
      acc.byGroup[k] = (acc.byGroup[k] || 0) + v;
    return acc;
  },
  {
    files: 0,
    channels: 0,
    nodeTracks: 0,
    rotKeys: 0,
    transKeys: 0,
    missing: 0,
    structural: 0,
    advisory: 0,
    byGroup: {},
  },
);

console.log(JSON.stringify({ total, files: reports.length }, null, 2));
const hardBad = reports.filter((r) => r.error || r.structural);
const warn = reports.filter((r) => !r.error && (r.missing || r.advisory));
for (const r of hardBad) {
  console.log(
    `!! ${r.stem} err=${r.error || 0} structural=${r.structural || 0} missing=${r.missing || 0} advisory=${r.advisory || 0}`,
  );
  for (const d of (r.structuralDetails || []).slice(0, 4))
    console.log('   ', JSON.stringify(d));
}
if (warn.length) {
  console.log(
    `warn: ${warn.length} files have missing/advisory entries (not hard failures)`,
  );
}
if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(
    outJson,
    JSON.stringify(
      { generatedAt: new Date().toISOString(), total, reports },
      null,
      2,
    ),
  );
  console.log('wrote', outJson);
}
process.exitCode = hardBad.length ? 1 : 0;

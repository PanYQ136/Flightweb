#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSET_ROOT, POSE_ROOT } from './pipelinePaths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GLB_DIR = ASSET_ROOT;
const POSE_DIR = POSE_ROOT;
const OUT_DIR = path.join(HERE, 'output');
const DOC_DIR = path.join(
  process.env.FLIGHTWEB_ARTIFACT_DIR || 'D:/System/文档/Doubao',
  'fsltl-audit-check',
);
const MANIFEST = path.join(GLB_DIR, 'animation-audit.json');

const RE = {
  flap: /TRAILING_EDGE_FLAPS|^flaps?$|^FLAPS|flaps_extend/i,
  gear: /GEAR|tire|wheel|steer/i,
  ground: /SIM_ON_GROUND/i,
  reverse: /REVERS|THRUST_REV|REVERSER/i,
  fan: /ENG_N1_RPM|ENG_SPIN|eng_fan_blades|(^|_| )fan|engine\d*_?fan|N1_.*blur|eng_blur/i,
  prop: /PROP_ROTATION|prop[_\d]*(blur|blurred|spin|rotor)|PROP_(BLURRED|SPIN|CENTER)|prop_(left|right|center)|prop\d?_/i,
  tire: /tire|wheel_roll|WHEEL_ROTATION/i,
  exclude:
    /still|slow|beacon|light|strake|cowl|nacelle|pylon|rev|reverse|thrust|engines$/i,
};

function readGlbJson(buf) {
  let off = 12;
  while (off < buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    if (type === 0x4e4f534a)
      return JSON.parse(buf.subarray(off + 8, off + 8 + len).toString('utf8'));
    off += 8 + len;
  }
  throw new Error('missing GLB JSON');
}

function parseName(nodeName) {
  const marker = '_anim_';
  const at = nodeName.indexOf(marker);
  const semantic = at >= 0 ? nodeName.slice(at + marker.length) : nodeName;
  const m = semantic.match(/^(.*?)(?:_(\d+))?$/);
  return {
    semantic,
    base: m ? m[1] : semantic,
    variant: m && m[2] != null ? Number(m[2]) : null,
  };
}

function qMul(a, b) {
  const [x, y, z, w] = a;
  const [bx, by, bz, bw] = b;
  return [
    w * bx + x * bw + y * bz - z * by,
    w * by - x * bz + y * bw + z * bx,
    w * bz + x * by - y * bx + z * bw,
    w * bw - x * bx - y * by - z * bz,
  ];
}
const qInv = (q) => [-q[0], -q[1], -q[2], q[3]];

function rotationAxis(track, restR) {
  if (!track?.keys?.length)
    return {
      constant: true,
      axis: null,
      localDominant: null,
      worldDominant: null,
    };
  const rest = restR || [0, 0, 0, 1];
  const target = track.keys
    .map((k) => k.slice(1))
    .find((q) => q.some((v, i) => Math.abs(v - rest[i]) > 1e-4));
  if (!target)
    return {
      constant: true,
      axis: null,
      localDominant: null,
      worldDominant: null,
    };
  const d = qMul(target, qInv(rest));
  const norm = Math.hypot(...d) || 1;
  const axis = [d[0] / norm, d[1] / norm, d[2] / norm];
  const localDominant = ['X', 'Y', 'Z'][
    axis.reduce((m, v, i) => (Math.abs(v) > Math.abs(axis[m]) ? i : m), 0)
  ];
  return { constant: false, axis, localDominant, worldDominant: null };
}

function quaternionMatrix(q) {
  const [x, y, z, w] = q;
  return [
    1 - 2 * (y * y + z * z),
    2 * (x * y - z * w),
    2 * (x * z + y * w),
    2 * (x * y + z * w),
    1 - 2 * (x * x + z * z),
    2 * (y * z - x * w),
    2 * (x * z - y * w),
    2 * (y * z + x * w),
    1 - 2 * (x * x + y * y),
  ];
}
function trsMatrix(t, q, s = [1, 1, 1]) {
  const r = quaternionMatrix(q || [0, 0, 0, 1]);
  return [
    r[0] * s[0],
    r[1] * s[1],
    r[2] * s[2],
    t?.[0] || 0,
    r[3] * s[0],
    r[4] * s[1],
    r[5] * s[2],
    t?.[1] || 0,
    r[6] * s[0],
    r[7] * s[1],
    r[8] * s[2],
    t?.[2] || 0,
    0,
    0,
    0,
    1,
  ];
}
function matMul(a, b) {
  const o = Array(16).fill(0);
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 4; c++)
      for (let k = 0; k < 4; k++) o[r * 4 + c] += a[r * 4 + k] * b[k * 4 + c];
  return o;
}
function worldRest(nodes, parentMap, index, cache = new Map()) {
  if (index == null) return null;
  if (cache.has(index)) return cache.get(index);
  const n = nodes[index];
  const local =
    n.matrix ||
    trsMatrix(n.translation || [0, 0, 0], n.rotation || [0, 0, 0, 1]);
  const parent = parentMap.get(index);
  const world =
    parent == null
      ? local
      : matMul(worldRest(nodes, parentMap, parent, cache), local);
  cache.set(index, world);
  return world;
}
function worldAxis(nodes, parentMap, index, axis) {
  const world = worldRest(nodes, parentMap, index);
  if (!world || !axis) return null;
  const v = [
    world[0] * axis[0] + world[1] * axis[1] + world[2] * axis[2],
    world[4] * axis[0] + world[5] * axis[1] + world[6] * axis[2],
    world[8] * axis[0] + world[9] * axis[1] + world[10] * axis[2],
  ];
  if (Math.hypot(...v) < 1e-6) return null;
  return ['X', 'Y', 'Z'][
    v.reduce((m, val, i) => (Math.abs(val) > Math.abs(v[m]) ? i : m), 0)
  ];
}

function loadGlb(file) {
  const g = readGlbJson(fs.readFileSync(file));
  const parentMap = new Map();
  const nodes = (g.nodes || []).map((n, i) => ({
    index: i,
    name: n.name || `node_${i}`,
    translation: n.translation || null,
    rotation: n.rotation || null,
    matrix: n.matrix || null,
    mesh: n.mesh ?? null,
    children: n.children || [],
  }));
  nodes.forEach((n) =>
    (n.children || []).forEach((c) => parentMap.set(c, n.index)),
  );
  return { nodes, parentMap };
}

function matchProduct(ctx, sourceName) {
  const nodes = ctx?.nodes || [];
  const exact = nodes.find((n) => n.name === sourceName);
  if (exact) return { product: exact, matchType: 'exact' };
  const sem = parseName(sourceName).semantic;
  const suffix = nodes.filter(
    (n) => n.name.endsWith(sem) || n.name.includes(sem),
  );
  if (suffix[0]) return { product: suffix[0], matchType: 'suffix' };
  const base = parseName(sourceName).base;
  const baseMatch = nodes.filter((n) => parseName(n.name).base === base);
  if (baseMatch[0])
    return { product: baseMatch[0], matchType: 'base_variant_shift' };
  return { product: null, matchType: 'none' };
}

function trackRange(track) {
  if (!track?.keys)
    return { min: [0, 0, 0], max: [0, 0, 0], constant: true, keyCount: 0 };
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (const k of track.keys)
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], k[i + 1]);
      max[i] = Math.max(max[i], k[i + 1]);
    }
  const constant = track.keys.every((k) =>
    track.keys[0].slice(1).every((v, i) => Math.abs(v - k[i + 1]) < 1e-6),
  );
  return { min, max, constant, keyCount: track.keys.length };
}

function analyze(pose, ctx) {
  const families = {
    flap: [],
    reverse: [],
    fan: [],
    prop: [],
    tire: [],
    ground: [],
  };
  const issues = [];
  const counts = {
    flapNodes: 0,
    reverseNodes: 0,
    fanActive: 0,
    propActive: 0,
    tire: 0,
    excludedStillSlow: 0,
    unmatched: 0,
    constantRotors: 0,
    suspectAxisY: 0,
    restMismatch: 0,
  };
  for (const [animName, def] of Object.entries(pose.anims || {})) {
    const nodes = Object.entries(def.nodes || {}).map(([nodeName, nd]) => {
      const match = matchProduct(ctx, nodeName),
        product = match.product;
      const trans = trackRange(nd.tracks?.translation);
      const axis = rotationAxis(nd.tracks?.rotation, nd.rest?.r);
      axis.worldDominant = product
        ? worldAxis(ctx.nodes, ctx.parentMap, product.index, axis.axis) ||
          axis.localDominant
        : null;
      const productT = product?.translation || [0, 0, 0];
      const restMismatch = nd.rest?.t
        ? Math.hypot(...nd.rest.t.map((v, i) => v - (productT[i] || 0))) > 0.01
        : false;
      return {
        nodeName,
        productName: product?.name || null,
        matched: !!product,
        matchType: match.matchType,
        translationRange: trans.max.map((v, i) => v - trans.min[i]),
        constantRotation: axis.constant,
        axis: axis.worldDominant,
        localAxis: axis.localDominant,
        restMismatch,
        restT: nd.rest?.t || null,
      };
    });
    if (RE.flap.test(animName)) families.flap.push({ animName, nodes });
    if (RE.reverse.test(animName))
      families.reverse.push({
        animName,
        nodes,
        maxTranslation: Math.max(...nodes.flatMap((n) => n.translationRange)),
      });
    if (RE.ground.test(animName)) families.ground.push({ animName, nodes });
    for (const n of nodes) {
      const name = `${animName} ${n.nodeName}`;
      const excluded = RE.exclude.test(n.nodeName) || RE.exclude.test(animName);
      if (RE.fan.test(name) || RE.prop.test(name) || RE.tire.test(name)) {
        if (RE.tire.test(name)) {
          families.tire.push({ animName, nodes: [n] });
          counts.tire++;
          continue;
        }
        if (excluded) {
          counts.excludedStillSlow++;
          continue;
        }
        const kind = RE.prop.test(name) ? 'prop' : 'fan';
        families[kind].push({ animName, nodes: [n] });
        counts[kind === 'prop' ? 'propActive' : 'fanActive']++;
        if (!n.matched) counts.unmatched++;
        if (n.constantRotation) counts.constantRotors++;
        if (n.axis === 'Y') counts.suspectAxisY++;
        if (n.restMismatch) counts.restMismatch++;
      }
    }
  }
  const flapNodes = families.flap.flatMap((a) => a.nodes);
  counts.flapNodes = flapNodes.length;
  counts.reverseNodes = families.reverse.flatMap((a) => a.nodes).length;
  if (!families.flap.length) issues.push('flap_no_pose_track');
  if (flapNodes.some((n) => n.matchType === 'none'))
    issues.push('flap_node_unmatched');
  else if (flapNodes.some((n) => n.matchType === 'base_variant_shift'))
    issues.push('flap_node_variant_shift');
  const flapNames = families.flap.map((a) => a.animName);
  if (
    flapNames.some((n) => /LEFT/i.test(n)) &&
    !flapNames.some((n) => /RIGHT/i.test(n))
  )
    issues.push('flap_left_only');
  if (families.reverse.length) {
    issues.push('reverse_translation_track_present');
    if (
      families.reverse.some((a) =>
        a.nodes.some(
          (n) => RE.ground.test(n.nodeName) || RE.gear.test(n.nodeName),
        ),
      )
    )
      issues.push('reverse_node_name_ground_like');
  }
  if (!counts.fanActive && !counts.propActive)
    issues.push('spinner_no_active_track');
  if (
    counts.fanActive + counts.propActive === 0 &&
    counts.excludedStillSlow > 0
  )
    issues.push('spinner_only_still_or_slow');
  if (counts.constantRotors > 0) issues.push('spinner_rotation_constant');
  if (counts.suspectAxisY > 0) issues.push('spinner_axis_world_Y_suspect');
  if (counts.restMismatch > 0) issues.push('spinner_rest_translation_mismatch');
  if (counts.unmatched > 0) issues.push('spinner_node_unmatched');
  return { families, counts, issues };
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const byCode = new Map();
  for (const m of manifest.models) {
    if (m.status === 'debug_asset') continue;
    if (!byCode.has(m.code)) byCode.set(m.code, []);
    byCode.get(m.code).push(m);
  }
  const families = [];
  const missingModels = [];
  for (const [code, models] of [...byCode.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const matched = models.find((m) => m.pose?.matched);
    if (!matched) {
      missingModels.push(
        ...models.map((m) => ({
          code,
          file: m.file,
          status: m.status,
          nodeCount: m.nodeCount,
          candidateFlap: m.candidateFlap,
          candidateSpinner: m.candidateSpinner,
        })),
      );
      families.push({
        code,
        modelCount: models.length,
        status: 'pose_missing',
        issues: ['missing_pose'],
        models: models.map((m) => m.file),
      });
      continue;
    }
    const poseFile = path.join(
      POSE_DIR,
      matched.pose.poseCode,
      `${matched.pose.poseCode}.poses.json`,
    );
    const pose = JSON.parse(fs.readFileSync(poseFile, 'utf8'));
    const glbFile = path.join(GLB_DIR, matched.file);
    const ctx = fs.existsSync(glbFile)
      ? loadGlb(glbFile)
      : { nodes: [], parentMap: new Map() };
    const analysis = analyze(pose, ctx);
    families.push({
      code,
      poseCode: matched.pose.poseCode,
      modelCount: models.length,
      representative: matched.file,
      status: matched.status,
      issues: analysis.issues,
      counts: analysis.counts,
      samples: {
        flaps: analysis.families.flap,
        reversers: analysis.families.reverse,
        spinners: [...analysis.families.fan, ...analysis.families.prop],
      },
      models: models.map((m) => m.file),
    });
  }
  const issueCount = {};
  for (const f of families)
    for (const i of f.issues) issueCount[i] = (issueCount[i] || 0) + 1;
  const report = {
    generatedAt: new Date().toISOString(),
    global: [
      {
        id: 'demo_skip_pose_flaps',
        note: '验证台 preUpdate 调 setState 时 skipFlaps=true，襟翼按钮只驱动铰链 meta，不驱动 poses 襟翼轨道。',
      },
      {
        id: 'production_flap_inferred',
        note: '生产链路按离地高度/地速推断襟翼与起落架，没有独立襟翼状态；近地默认放襟翼，表现为只有落轮/地面时襟翼动。',
      },
      {
        id: 'visual_axis_required',
        note: '静态世界轴判断基于节点层级和静止四元数；最终仍需 Cesium 验证台目视确认。',
      },
    ],
    summary: {
      families: families.length,
      missingModels: missingModels.length,
      issueCount,
    },
    families,
    missingModels,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(DOC_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, 'animation-symptoms.json'),
    JSON.stringify(report, null, 2),
    'utf8',
  );
  const lines = [
    '# FSLTL 动画症状静态审计',
    '',
    `生成时间：${report.generatedAt}`,
    `机型族：${report.summary.families}；缺姿态表模型：${report.summary.missingModels}`,
    '',
    '## 全局线索',
    '',
  ];
  for (const g of report.global) lines.push(`- **${g.id}**：${g.note}`);
  lines.push('', '## 问题计数', '');
  for (const [k, v] of Object.entries(issueCount).sort())
    lines.push(`- ${k}: ${v}`);
  for (const f of families) {
    lines.push('', `## ${f.code}（${f.modelCount} 架，${f.status}）`, '');
    if (f.representative) lines.push(`代表模型：${f.representative}`);
    lines.push(`问题：${f.issues.join(', ') || '无明显静态症状'}`);
    if (f.counts)
      lines.push(
        `统计：襟翼 ${f.counts.flapNodes}，反推 ${f.counts.reverseNodes}，风扇 ${f.counts.fanActive}，螺旋桨 ${f.counts.propActive}，排除静止/慢车 ${f.counts.excludedStillSlow}，常量转子 ${f.counts.constantRotors}，世界 Y 轴可疑 ${f.counts.suspectAxisY}，原点偏移 ${f.counts.restMismatch}`,
      );
    for (const a of f.samples?.flaps || [])
      lines.push(
        `- 襟翼 ${a.animName}：${a.nodes
          .slice(0, 8)
          .map(
            (n) =>
              `${n.nodeName}->${n.productName || '未匹配'}[${n.matchType}]`,
          )
          .join('；')}`,
      );
    for (const a of f.samples?.reversers || [])
      lines.push(
        `- 反推 ${a.animName}：最大平移 ${a.maxTranslation.toFixed(4)}；${a.nodes.map((n) => `${n.nodeName}->${n.productName || '未匹配'} [${n.translationRange.map((x) => x.toFixed(4)).join(',')}]`).join('；')}`,
      );
    for (const a of f.samples?.spinners || [])
      lines.push(
        `- 转子 ${a.animName}：${a.nodes.map((n) => `${n.nodeName}->${n.productName || '未匹配'} axis=${n.axis || '-'} local=${n.localAxis || '-'} constant=${n.constantRotation} restMismatch=${n.restMismatch}`).join('；')}`,
      );
  }
  fs.writeFileSync(
    path.join(DOC_DIR, 'animation-symptoms.md'),
    lines.join('\n'),
    'utf8',
  );
  console.table(report.summary.issueCount);
}
main();

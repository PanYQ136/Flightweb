#!/usr/bin/env node
/**
 * FSLTL 全量动画审计：扫描烘焙 GLB 的节点、动画通道、姿态 JSON 匹配情况，
 * 生成验证台可直接读取的 manifest。
 *
 * 输出：
 *  - tools/flap-pipeline/output/animation-audit.json（留档）
 *  - 02-成品资产/out/fsltl-baked/animation-audit.json（本地静态服务读取）
 *
 * 说明：本脚本只做静态结构检查，不代表视觉可上线；候选节点仍需在 Cesium 验证台逐档确认。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const GLB_DIR = process.env.FSLTL_GLB_DIR || 'D:/FlightWeb/02-成品资产/out/fsltl-baked';
const POSE_DIR = path.join(REPO_ROOT, 'public', 'models', 'fsltl');
const OUT_DIR = path.join(HERE, 'output');
const OUT_MANIFEST = path.join(GLB_DIR, 'animation-audit.json');
const DEBUG_RE = /(_before_hinge|_cut|_split|_wing|_flaps|_v1|_v2)$/i;

function readGlbJson(buf) {
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not GLB');
  let off = 12;
  while (off < buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    if (type === 0x4e4f534a) return JSON.parse(buf.subarray(off + 8, off + 8 + len).toString('utf8'));
    off += 8 + len;
  }
  throw new Error('missing JSON chunk');
}

function roleOf(name) {
  const n = String(name || '').toLowerCase();
  if (/beacon|light|lamp|strobe|spot|landing|nav/.test(n)) return 'lights';
  if (/gear|strut|wheel|wheelwell/.test(n)) return 'gear';
  const spinnerExcluded = /still|slow|strake|cowl|nacelle|pylon|rev|reverse|thrust|engines$/.test(n);
  if (!spinnerExcluded && /eng_n1_rpm|eng_spin|eng_fan_blades|(^|_| )fan( blades)?( _| |_)(left|right|0|1|2)?$|engine\d*_?fan|n1_.*blur|prop_rotation|prop[_\d]*(blur|blurred|spin|rotor)|prop_(blurred|spin|center)|prop_(left|right|center)(_|$)/.test(n)) return 'spinner';
  if (/n1|fan|tire|blade|engine/.test(n)) return 'engine';
  if (/spoiler|air.?brake|speed.?brake/.test(n)) return 'spoiler';
  if (/slat|leading.?edge|krueger/.test(n)) return 'slat';
  if (/track|fairing|slot/.test(n)) return 'track_or_fairing';
  if (/flaperon/.test(n)) return 'flaperon';
  if (/flap|trailing.?edge/.test(n)) return 'flap';
  if (/bone|armature/.test(n)) return 'bone';
  return null;
}

function familyFromFile(fileName) {
  const base = fileName.replace(/\.glb$/i, '');
  const noPrefix = base.replace(/^FSLTL_/i, '');
  const parts = noPrefix.split('_');
  const code = (parts[0] || '').toLowerCase();
  const livery = parts.slice(1).join('_').toLowerCase();
  return { base, code, livery, debug: DEBUG_RE.test(base) };
}

function poseStats(code, poseDirs) {
  const cargoBase = code.replace(/f$/, '');
  let poseCode = poseDirs.includes(code) ? code : null;
  if (!poseCode && cargoBase !== code && poseDirs.includes(cargoBase)) poseCode = cargoBase;
  if (!poseCode) {
    poseCode = poseDirs.find((p) => p === `${code}f` || p === `${cargoBase}f`) || null;
  }
  if (!poseCode) return { matched: false, poseCode: null, poseUrl: null, animCount: 0, nodeCount: 0, channelCount: 0 };
  const poseFile = path.join(POSE_DIR, poseCode, `${poseCode}.poses.json`);
  if (!fs.existsSync(poseFile)) return { matched: false, poseCode, poseUrl: null, animCount: 0, nodeCount: 0, channelCount: 0 };
  const pose = JSON.parse(fs.readFileSync(poseFile, 'utf8'));
  const anims = pose.anims || {};
  let nodeCount = 0;
  let channelCount = 0;
  for (const def of Object.values(anims)) {
    for (const nd of Object.values(def.nodes || {})) {
      nodeCount += 1;
      channelCount += Object.keys(nd.tracks || {}).length;
    }
  }
  return {
    matched: true,
    poseCode,
    poseUrl: `/flight-web/public/models/fsltl/${poseCode}/${poseCode}.poses.json`,
    animCount: Object.keys(anims).length,
    nodeCount,
    channelCount,
  };
}

function auditFile(file, poseDirs) {
  const fileName = path.basename(file);
  const fam = familyFromFile(fileName);
  const stat = fs.statSync(file);
  const buf = fs.readFileSync(file);
  let g;
  try {
    g = readGlbJson(buf);
  } catch (err) {
    return { file: fileName, error: String(err?.message || err), ...fam, sizeBytes: stat.size };
  }

  const nodes = g.nodes || [];
  const roles = {};
  const roleSamples = {};
  const bones = [];
  const meshIds = new Set();
  const nodeList = [];

  nodes.forEach((node, index) => {
    const name = node.name || `node_${index}`;
    const role = roleOf(name);
    if (node.mesh != null) meshIds.add(node.mesh);
    if (role) {
      roles[role] = (roles[role] || 0) + 1;
      (roleSamples[role] ||= []).push(name);
    }
    if (role === 'bone') bones.push(name);
    nodeList.push({ index, name, role, mesh: node.mesh ?? null, hasMesh: node.mesh != null });
  });

  const animations = (g.animations || []).map((anim, ai) => {
    const channels = (anim.channels || []).map((ch) => ({
      node: nodes[ch.target.node]?.name || `node_${ch.target.node}`,
      path: ch.target.path,
    }));
    return {
      index: ai,
      name: anim.name || `animation_${ai}`,
      channelCount: channels.length,
      channels,
    };
  });

  const animChannels = animations.reduce((sum, a) => sum + a.channelCount, 0);
  const pose = poseStats(fam.code, poseDirs);

  const candidateFlap = (roles.flap || 0) + (roles.flaperon || 0);
  const candidateSpinner = roles.spinner || 0;
  const isHingedReference = /_hinged$/i.test(fam.base);
  const status = fam.debug
    ? 'debug_asset'
    : isHingedReference
      ? 'hinged_reference'
      : pose.matched
        ? 'pose_matched'
        : 'pose_missing';

  return {
    file: fileName,
    url: `/out/fsltl-baked/${encodeURIComponent(fileName)}`,
    sizeBytes: stat.size,
    status,
    ...fam,
    nodeCount: nodes.length,
    meshCount: meshIds.size,
    animationCount: animations.length,
    animChannels,
    roles,
    candidateFlap,
    candidateSpinner,
    bones: bones.length,
    samples: Object.fromEntries(Object.entries(roleSamples).map(([role, names]) => [role, names.slice(0, 8)])),
    animations: animations.map(({ index, name, channelCount }) => ({ index, name, channelCount })),
    pose,
    flapMetaUrl: /B789.*_hinged$/i.test(fam.base) ? '/out/fsltl-baked/b789.flap-hinges.json' : null,
  };
}

function main() {
  const poseDirs = fs.existsSync(POSE_DIR)
    ? fs.readdirSync(POSE_DIR, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^[a-z0-9]+$/.test(e.name) && e.name !== 'tex')
        .map((e) => e.name)
    : [];
  const files = fs.readdirSync(GLB_DIR)
    .filter((f) => f.toLowerCase().endsWith('.glb'))
    .map((f) => path.join(GLB_DIR, f))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));

  const models = files.map((file) => {
    try {
      return auditFile(file, poseDirs);
    } catch (err) {
      return { file: path.basename(file), error: String(err?.message || err) };
    }
  });

  const summary = {
    generatedAt: new Date().toISOString(),
    total: models.length,
    poseMatched: models.filter((m) => m.status === 'pose_matched').length,
    poseMissing: models.filter((m) => m.status === 'pose_missing').length,
    hingedReference: models.filter((m) => m.status === 'hinged_reference').length,
    debug: models.filter((m) => m.status === 'debug_asset').length,
    candidateFlap: models.filter((m) => m.candidateFlap > 0).length,
    candidateSpinner: models.filter((m) => m.candidateSpinner > 0).length,
    poseDirs,
  };

  const manifest = { summary, models };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'animation-audit.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(OUT_MANIFEST, JSON.stringify(manifest, null, 2), 'utf8');
  console.table(summary);
  console.log('MANIFEST', OUT_MANIFEST);
}

main();

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.FSLTL_GLB_DIR || 'D:/FlightWeb/02-成品资产/out/fsltl-baked';
const OUT = path.join(HERE, 'output', 'flap-scan-report.json');
const ARGS = process.argv.slice(2);
const INPUT = ARGS[0] ? path.resolve(ARGS[0]) : ROOT;

const COMP_SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const COMP_NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function readGlb(buf) {
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not GLB');
  let off = 12;
  const chunks = [];
  while (off < buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    chunks.push({ type, data: buf.subarray(off + 8, off + 8 + len) });
    off += 8 + len;
  }
  const jsonChunk = chunks.find((c) => c.type === 0x4e4f534a);
  return { json: JSON.parse(jsonChunk.data.toString('utf8')) };
}

function accessorArray(g, buf, index) {
  const a = g.accessors[index];
  const bv = g.bufferViews[a.bufferView];
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const n = a.count * COMP_NUM[a.type];
  const out = [];
  for (let k = 0; k < n; k++) {
    const p = base + k * COMP_SIZE[a.componentType];
    if (a.componentType === 5126) out.push(buf.readFloatLE(p));
    else if (a.componentType === 5125) out.push(buf.readUInt32LE(p));
    else if (a.componentType === 5123) out.push(buf.readUInt16LE(p));
    else if (a.componentType === 5122) out.push(buf.readInt16LE(p));
    else if (a.componentType === 5121) out.push(buf.readUInt8(p));
    else out.push(buf.readInt8(p));
  }
  return out;
}

function boundsFromMesh(g, buf, meshIndex) {
  const mesh = g.meshes[meshIndex];
  if (!mesh) return null;
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  let found = false;
  for (const prim of mesh.primitives) {
    const pos = prim.attributes.POSITION;
    if (pos == null) continue;
    const arr = accessorArray(g, buf, pos);
    for (let i = 0; i < arr.length; i += 3) {
      found = true;
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], arr[i + k]);
        max[k] = Math.max(max[k], arr[i + k]);
      }
    }
  }
  if (!found) return null;
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) return null;
  return { min, max };
}

function classify(name) {
  const n = name.toLowerCase();
  if (/slat|leading.?edge/.test(n)) return 'slat';
  if (/flaperon|flap.?r/.test(n)) return 'flaperon';
  if (/track|fairing|slot|krueger/.test(n)) return 'track_or_fairing';
  if (/spoiler|air.?brake|speed.?brake/.test(n)) return 'spoiler';
  if (/gear|strut|wheel|wheel.?well/.test(n)) return 'gear';
  if (/flap|trailing.?edge/.test(n)) return 'flap';
  return null;
}

function descendantMeshes(g, startIndex) {
  const out = [];
  const walk = (i) => {
    const node = g.nodes[i];
    if (!node) return;
    if (node.mesh != null) out.push(node.mesh);
    for (const child of node.children || []) walk(child);
  };
  walk(startIndex);
  return out;
}

function scanFile(file) {
  const buf = fs.readFileSync(file);
  const { json: g } = readGlb(buf);
  const parentOf = new Map();
  (g.nodes || []).forEach((node, i) => {
    for (const child of node.children || []) parentOf.set(child, i);
  });

  const nodes = (g.nodes || []).map((node, i) => {
    const role = classify(node.name || '');
    if (!role) return null;
    const p = parentOf.get(i);
    const meshes = descendantMeshes(g, i);
    return {
      index: i,
      name: node.name,
      role,
      mesh: node.mesh,
      meshCount: meshes.length,
      meshes,
      parent: p == null ? null : g.nodes[p]?.name,
      translation: node.translation,
      bounds: node.mesh == null ? null : boundsFromMesh(g, buf, node.mesh),
    };
  }).filter(Boolean);

  const animations = (g.animations || []).map((anim, ai) => ({
    index: ai,
    name: anim.name || `animation_${ai}`,
    channels: (anim.channels || []).map((ch) => ({
      node: g.nodes[ch.target.node]?.name || `node_${ch.target.node}`,
      path: ch.target.path,
    })),
  }));

  const byRole = {};
  for (const node of nodes) byRole[node.role] = (byRole[node.role] || 0) + 1;

  return {
    file: path.basename(file),
    nodeCount: (g.nodes || []).length,
    meshCount: (g.meshes || []).length,
    animationCount: animations.length,
    byRole,
    nodes,
    animations: animations.filter((a) => /flap|trailing|spoiler|gear|wheel|strut/i.test(a.name)),
  };
}

function listGlb(dir) {
  if (fs.existsSync(dir) && fs.statSync(dir).isFile()) return [dir];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.glb'))
    .map((e) => path.join(dir, e.name));
}

const files = listGlb(INPUT);
const report = files.map((file) => {
  try {
    return scanFile(file);
  } catch (err) {
    return { file: path.basename(file), error: String(err && err.message || err) };
  }
});

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

const summary = report.map((r) => ({
  file: r.file,
  error: r.error,
  nodes: r.nodeCount,
  anims: r.animationCount,
  flaps: r.byRole?.flap || 0,
  flaperons: r.byRole?.flaperon || 0,
  track: r.byRole?.track_or_slat || 0,
  spoilers: r.byRole?.spoiler || 0,
}));
console.table(summary);
console.log('REPORT', OUT);

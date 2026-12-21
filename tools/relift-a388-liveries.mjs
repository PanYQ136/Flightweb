#!/usr/bin/env node
/**
 * R25：给已 retuck 的 A388 涂装 GLB 重新装回可动襟翼动画。
 *
 * 背景：tools/retuck-a388-liveries.mjs（R22）把 11 个 flap_ratio 组的转轴搬到
 * 主翼前缘接触线并预收 7°（rest = qx(-7°)），随后为了保住修正后的静止姿态，
 * 把 flap_ratio / slat_ratio 两条内置动画整条删掉了 → 运行态内置动画驱动
 * 拿不到襟翼通道，A388 涂装襟翼永久冻结。
 *
 * 做法：在 retuck 后的节点上重建一条 `libxplanemp/controls/flap_ratio`
 * glTF 动画，只写 11 个转轴节点的 rotation 通道（不碰 translation，翼面
 * 铰链位置仍是 retuck 写好的 H）：
 *   t=0 → 当前 rest 四元数 qx(-7°)（与静止姿态逐位一致，不破面）
 *   t=1 → qDefl ⊗ qRest（qDefl 取自未 retuck 的原始 Bluebell 动画满偏帧，
 *         即绕原铰链轴再偏转 45°；纯 X 轴面板等价于 qx(38°)）
 * 这样 Cesium 内置动画在 flaps=0 时写入的矩阵与静止姿态相同，flaps→1 时
 * 面板绕 retuck 后的真实前缘铰链下偏。缝翼保持 retuck 后的静止姿态不动。
 *
 *   node tools/relift-a388-liveries.mjs --all
 *   node tools/relift-a388-liveries.mjs --all --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'D:/FlightWeb';
const PROJ = path.join(ROOT, '01-运行核心/flight-web');
const LIVERY_DIR = path.join(PROJ, 'public/models/fsltl/a388/liveries');
const BACKUP_DIR = path.join(ROOT, '_logs/a388-relift/backup');
const REPORT = path.join(ROOT, '_logs/a388-relift/relift-report.json');
const ANIM_NAME = 'libxplanemp/controls/flap_ratio';
const ANGLE_DEG = -7;

/**
 * 原始 Bluebell A388 rig 在 flaps=100% 时每个 flap_ratio 转轴节点的局部旋转
 * （未 retuck 的 backup/ANA_KAI.glb 动画末帧；32 套涂装共用同一套 rig）。
 */
const A388_FLAP_FULL_DEFLECTION = {
  'node73_anim_libxplanemp/controls/flap_ratio': [0.3826788, 0.0005924, 0.0017672, 0.9238795],
  'node75_anim_libxplanemp/controls/flap_ratio': [0.38268, 0, -0.0016532, 0.9238795],
  'node77_anim_libxplanemp/controls/flap_ratio': [0.382623, 0.0027465, -0.0062309, 0.9238795],
  'node79_anim_libxplanemp/controls/flap_ratio': [0.3826788, 0.0002296, 0.0018457, 0.9238795],
  'node81_anim_libxplanemp/controls/flap_ratio': [0.3826762, 0.0006173, -0.0022862, 0.9238795],
  'node83_anim_libxplanemp/controls/flap_ratio': [0.3608395, -0.0400298, -0.1209923, 0.9238795],
  'node85_anim_libxplanemp/controls/flap_ratio': [0.3619921, 0.0378616, 0.1182147, 0.9238795],
  'node87_anim_libxplanemp/controls/flap_ratio': [0.3455203, 0.0399648, 0.1595782, 0.9238795],
  'node89_anim_libxplanemp/controls/flap_ratio': [0.3625195, 0.0735873, 0.0980358, 0.9238795],
  'node91_anim_libxplanemp/controls/flap_ratio': [0.3446485, -0.0398113, -0.1614897, 0.9238795],
  'node93_anim_libxplanemp/controls/flap_ratio': [0.3581588, -0.0851268, -0.1045101, 0.9238795],
};

function readGlb(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error(`${file}: not GLB`);
  const total = b.readUInt32LE(8);
  let off = 12, json, bin;
  while (off < total) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4), d = b.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(d.toString('utf8').trim());
    else if (type === 0x004e4942) bin = Buffer.from(d);
    off += 8 + len;
  }
  if (!json || !bin) throw new Error(`${file}: missing JSON/BIN chunk`);
  return { json, bin };
}

function writeGlb(json, bin) {
  const s = JSON.stringify(json);
  const jb = Buffer.concat([Buffer.from(s), Buffer.alloc((4 - (s.length % 4)) % 4, 0x20)]);
  const bb = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
  const h = Buffer.alloc(12);
  h.writeUInt32LE(0x46546c67, 0);
  h.writeUInt32LE(2, 4);
  h.writeUInt32LE(12 + 8 + jb.length + 8 + bb.length, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jb.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bb.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([h, jh, jb, bh, bb]);
}

/** Hamilton 积 a⊗b：R(a⊗b) = R(a)·R(b)（父坐标系下先 b 后 a）。 */
function quatMul(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function normalize(q) {
  const n = Math.hypot(...q) || 1;
  return q.map((v) => v / n);
}

function addLiftAnimation(json, bin) {
  const pivots = [];
  for (let i = 0; i < json.nodes.length; i++) {
    const n = json.nodes[i];
    if (n.name && A388_FLAP_FULL_DEFLECTION[n.name]) pivots.push({ index: i, node: n });
  }
  if (pivots.length !== 11) throw new Error(`expected 11 flap pivots, got ${pivots.length}`);
  // 幂等：先摘掉同名旧动画，再重建 accessors/bufferViews 前先删除尾部旧数据（仅当连续追加过）。
  json.animations = (json.animations || []).filter((a) => a.name !== ANIM_NAME);

  // 追加二进制数据（4 字节对齐）
  let append = Buffer.alloc((4 - (bin.length % 4)) % 4, 0);
  const chunks = [bin, append];
  let cursor = bin.length + append.length;
  const pushView = (dataBuf, stride) => {
    const bv = { buffer: 0, byteOffset: cursor, byteLength: dataBuf.length };
    if (stride) bv.byteStride = stride;
    chunks.push(dataBuf);
    cursor += dataBuf.length;
    json.bufferViews.push(bv);
    return json.bufferViews.length - 1;
  };
  const timeBuf = Buffer.alloc(8);
  timeBuf.writeFloatLE(0, 0);
  timeBuf.writeFloatLE(1, 4);
  const timeView = pushView(timeBuf);
  json.accessors.push({
    bufferView: timeView, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1],
  });
  const timeAcc = json.accessors.length - 1;

  const samplers = [];
  const channels = [];
  const rows = [];
  for (const { index, node } of pivots) {
    const qRest = normalize(node.rotation || [0, 0, 0, 1]);
    const qDefl = A388_FLAP_FULL_DEFLECTION[node.name];
    const qFull = normalize(quatMul(qDefl, qRest));
    const outBuf = Buffer.alloc(8 * 4);
    [...qRest, ...qFull].forEach((v, k) => outBuf.writeFloatLE(v, k * 4));
    const outView = pushView(outBuf);
    json.accessors.push({ bufferView: outView, componentType: 5126, count: 2, type: 'VEC4' });
    const outAcc = json.accessors.length - 1;
    samplers.push({ input: timeAcc, output: outAcc, interpolation: 'LINEAR' });
    channels.push({ sampler: samplers.length - 1, target: { node: index, path: 'rotation' } });
    rows.push({ node: node.name, rest: qRest.map((v) => +v.toFixed(5)), full: qFull.map((v) => +v.toFixed(5)) });
  }
  json.animations.push({ name: ANIM_NAME, samplers, channels });
  const newBin = Buffer.concat(chunks);
  json.buffers[0].byteLength = newBin.length;
  return { bin: newBin, rows };
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const all = argv.includes('--all');
  const codes = all
    ? fs.readdirSync(LIVERY_DIR).filter((f) => f.endsWith('.glb')).map((f) => path.basename(f, '.glb')).sort()
    : [];
  if (!codes.length) {
    console.error('usage: node tools/relift-a388-liveries.mjs --all [--dry-run]');
    process.exit(2);
  }
  if (!dryRun) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const reportRows = [];
  let skipped = 0;
  for (const code of codes) {
    const file = path.join(LIVERY_DIR, `${code}.glb`);
    const { json, bin } = readGlb(file);
    // 幂等：已装回 flap_ratio 动画的涂装直接跳过（不重复追加 accessor）。
    const existing = (json.animations || []).find((a) => a.name === ANIM_NAME);
    if (existing && existing.channels?.length === 11) {
      skipped++;
      continue;
    }
    const { bin: newBin } = addLiftAnimation(json, bin);
    // 只保留一个 buffer；不得有未引用的第二个 buffer
    if (json.buffers.length !== 1) throw new Error(`${code}: expected single buffer`);
    if (!dryRun) {
      const bak = path.join(BACKUP_DIR, `${code}.glb`);
      if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
      fs.writeFileSync(file, writeGlb(json, newBin));
    }
    reportRows.push({ code, bytes: newBin.length, animations: json.animations.length, channels: 11 });
  }
  const sample = reportRows[0];
  if (!dryRun && reportRows.length) {
    fs.mkdirSync(path.dirname(REPORT), { recursive: true });
    fs.writeFileSync(REPORT, JSON.stringify({ generatedAt: new Date().toISOString(), anim: ANIM_NAME, angleDeg: ANGLE_DEG, rows: reportRows }, null, 2));
  }
  console.log(JSON.stringify({ count: reportRows.length, skipped, dryRun, sample }, null, 2));
}
main();
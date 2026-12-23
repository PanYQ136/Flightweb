/**
 * FSLTL 节点 rest 提取、四元数夹角、重定基（rebase）与单族节点覆写。
 * 纯 Cesium 数学辅助，无驱动状态，不依赖 aircraftPose.js / aircraftPoseCore.js。
 */
import { Cartesian3, Matrix3, Matrix4, Quaternion } from 'cesium';

/**
 * 从成品节点矩阵安全拆出 rest TRS。
 * MSFS 的显隐控制节点常带 0 缩放或镜像负缩放；直接把矩阵转四元数会得到
 * 非单位旋转，写入 Cesium 后会 updateFrustums 崩。这里先按列长拆缩放，
 * 负行列式时把 X 轴符号归给缩放，再用“去缩放后的正交矩阵”求旋转。
 */
export function nodeRestFromMatrix(matrix) {
  if (!matrix) return null;
  const m3 = Matrix4.getMatrix3(matrix, new Matrix3());
  const c0 = Matrix3.getColumn(m3, 0, new Cartesian3());
  const c1 = Matrix3.getColumn(m3, 1, new Cartesian3());
  const c2 = Matrix3.getColumn(m3, 2, new Cartesian3());
  const sx = Cartesian3.magnitude(c0);
  const sy = Cartesian3.magnitude(c1);
  const sz = Cartesian3.magnitude(c2);
  if (sx < 1e-8 || sy < 1e-8 || sz < 1e-8) return null;
  const det = Matrix3.determinant(m3);
  const scale = [det < 0 ? -sx : sx, sy, sz];
  const rotM3 = new Matrix3();
  for (const [i, col] of [c0, c1, c2].entries()) {
    const normalized = Cartesian3.divideByScalar(
      col,
      scale[i],
      new Cartesian3(),
    );
    Matrix3.setColumn(rotM3, i, normalized, rotM3);
  }
  const q = Quaternion.fromRotationMatrix(rotM3, new Quaternion());
  return {
    t: [matrix[12], matrix[13], matrix[14]],
    r: [q.x, q.y, q.z, q.w],
    s: scale,
  };
}

/**
 * Angle between two quaternion orientations (radians).
 *
 * Cesium 1.138 has no `Quaternion.angleBetween`; its absence made the whole
 * pose driver reject every FSLTL animation with `poseError`, which is why
 * gear/flaps stayed at the source rest. q and -q represent the same
 * orientation, so the dot product is taken absolute before acos.
 */
export function quaternionAngleBetween(a, b) {
  const dot = Math.min(
    1,
    Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w),
  );
  return 2 * Math.acos(dot);
}

/**
 * 把一条按“源 glTF 绝对局部 TRS”烘焙的轨道，重定基到成品节点的 rest。
 *
 * FSLTL 源机和 gltfpack 成品即便同名同零件，根节点/父链仍可能带一点平移
 * （A388 扰流板实测 0.16~0.45 m）；直接把源绝对值写进成品节点会常驻错位。
 * 这里保留“相对源 rest 的增量”，再套到成品 rest：
 *   q_out = q_key × q_srcRest⁻¹ × q_targetRest   （父空间增量，右乘）
 *   t_out = t_targetRest + (t_key − t_srcRest)   （平移在父空间，不能再转）
 * 静止帧因此精确落在成品 rest，不会再把襟翼/起落架/扰流板拽离机体。
 */
export function rebaseToTarget(node, src, targetRest) {
  const srcRest = src.rest || {};
  const sq = Quaternion.unpack(srcRest.r || [0, 0, 0, 1], 0, new Quaternion());
  const invSq = Quaternion.inverse(sq, new Quaternion());
  const tq = Quaternion.unpack(targetRest.r, 0, new Quaternion());
  const st = srcRest.t || [0, 0, 0];
  const tracks = { ...(src.tracks || {}) };

  if (tracks.translation?.keys) {
    tracks.translation = {
      ...tracks.translation,
      keys: tracks.translation.keys.map((k) => [
        k[0],
        targetRest.t[0] + (k[1] - st[0]),
        targetRest.t[1] + (k[2] - st[1]),
        targetRest.t[2] + (k[3] - st[2]),
      ]),
    };
  }
  if (tracks.rotation?.keys) {
    const keys = tracks.rotation.keys.map((k) => {
      const q = new Quaternion(k[1], k[2], k[3], k[4]);
      const d = Quaternion.multiply(q, invSq, new Quaternion());
      const out = Quaternion.multiply(d, tq, new Quaternion());
      return [k[0], out.x, out.y, out.z, out.w];
    });
    // 相邻关键帧反向时 slerp 会走长弧（180° 附近尤其明显），统一翻到同半球。
    let prev = null;
    for (const k of keys) {
      if (
        prev &&
        prev[1] * k[1] + prev[2] * k[2] + prev[3] * k[3] + prev[4] * k[4] < 0
      ) {
        k[1] = -k[1];
        k[2] = -k[2];
        k[3] = -k[3];
        k[4] = -k[4];
      }
      prev = k;
    }
    tracks.rotation = { ...tracks.rotation, keys };
  }
  if (tracks.scale?.keys) {
    const ss = srcRest.s || [1, 1, 1];
    tracks.scale = {
      ...tracks.scale,
      keys: tracks.scale.keys.map((k) => [
        k[0],
        Math.abs(ss[0]) < 1e-8 ? k[1] : targetRest.s[0] * (k[1] / ss[0]),
        Math.abs(ss[1]) < 1e-8 ? k[2] : targetRest.s[1] * (k[2] / ss[1]),
        Math.abs(ss[2]) < 1e-8 ? k[3] : targetRest.s[2] * (k[3] / ss[2]),
      ]),
    };
  }
  return { ...src, node, rest: targetRest, tracks };
}

/**
 * 绑错节点的纠正：把绝对四元数换成「目标 rest × (源 rest⁻¹ × 该帧)」的增量，
 * 保证初始姿态不动，只接管增量旋转。
 */
export function rebaseOnto(src, target, conjugate = false) {
  const rot = src.tracks && src.tracks.rotation;
  if (!rot || !rot.keys || rot.keys.length < 2) return null;
  if (!src?.rest?.r) return null;
  const srcRest = Quaternion.unpack(src.rest.r, 0, new Quaternion());
  const invSrc = Quaternion.inverse(srcRest, new Quaternion());
  const tgtM = Matrix4.clone(target.matrix, new Matrix4());
  const tgtQ = Quaternion.fromRotationMatrix(
    Matrix4.getMatrix3(tgtM, new Matrix3()),
    new Quaternion(),
  );
  // 源/目标静止朝向不同（风扇盘常差 90°）时，源轴直接搬过去会转错面——
  // 先把增量旋转共轭到目标局部系：d' = rel ⊗ d ⊗ rel⁻¹，rel = tgtQ⁻¹ ⊗ srcRest。
  const rel = conjugate
    ? Quaternion.multiply(
        Quaternion.inverse(tgtQ, new Quaternion()),
        srcRest,
        new Quaternion(),
      )
    : null;
  const invRel = rel ? Quaternion.inverse(rel, new Quaternion()) : null;
  const keys = rot.keys.map((k) => {
    const q = new Quaternion(k[1], k[2], k[3], k[4]);
    let d = Quaternion.multiply(invSrc, q, new Quaternion());
    if (rel)
      d = Quaternion.multiply(
        Quaternion.multiply(rel, d, new Quaternion()),
        invRel,
        new Quaternion(),
      );
    const n = Quaternion.multiply(tgtQ, d, new Quaternion());
    return [k[0], n.x, n.y, n.z, n.w];
  });
  return {
    node: target,
    rest: {
      t: [tgtM[12], tgtM[13], tgtM[14]],
      r: [tgtQ.x, tgtQ.y, tgtQ.z, tgtQ.w],
      s: [1, 1, 1],
    },
    tracks: { ...src.tracks, rotation: { ...rot, keys } },
    srcName: src.srcName,
  };
}

/**
 * 风扇空节点 → 真实风扇盘（e290）。不能搬源轨道：源轴是发动机局部 Z，
 * 而 FanBlades 盘面法线是局部 X（实测引用顶点包围盒 0.163×1.981×1.981，
 * X 最薄），搬过来会像翻硬币。这里按盘面法线自造一条 360° 旋转轨道，
 * 四段关键帧避免 slerp 在 360° 处退化。
 */
export function applyFanNodeOverrides(
  model,
  nodes,
  family,
  tmax,
  fanOverrideMap,
) {
  const fanMap = fanOverrideMap.get(String(family).toLowerCase());
  if (!fanMap) return;
  for (let i = 0; i < nodes.length; i += 1) {
    const tgtName = fanMap.get(nodes[i].srcName);
    if (!tgtName) continue;
    const tgt = model.getNode(tgtName);
    if (!tgt) continue;
    const tgtRest = nodeRestFromMatrix(tgt.matrix);
    if (!tgtRest) continue;
    const tgtQ = Quaternion.unpack(tgtRest.r, 0, new Quaternion());
    const axis = new Cartesian3(1, 0, 0);
    const duration = tmax || 1;
    const SEG = 4;
    const keys = [];
    for (let s = 0; s <= SEG; s += 1) {
      const step = Quaternion.fromAxisAngle(
        axis,
        (s / SEG) * Math.PI * 2,
        new Quaternion(),
      );
      const q = Quaternion.multiply(tgtQ, step, new Quaternion());
      keys.push([(s / SEG) * duration, q.x, q.y, q.z, q.w]);
    }
    nodes[i] = {
      node: tgt,
      rest: tgtRest,
      tracks: { ...nodes[i].tracks, rotation: { keys } },
      srcName: nodes[i].srcName,
    };
  }
}

/** 绑错转向节点的纠正（e290）。 */
export function applySteerNodeOverride(
  model,
  nodes,
  family,
  animName,
  steerOverrideMap,
  isSteerFn,
) {
  const ovName = isSteerFn(animName)
    ? steerOverrideMap.get(String(family).toLowerCase())
    : null;
  const ovNode = ovName && nodes.length === 1 ? model.getNode(ovName) : null;
  if (ovNode) {
    const reb = rebaseOnto(nodes[0], ovNode);
    if (reb) nodes[0] = reb;
  }
}

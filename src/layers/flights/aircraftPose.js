/**
 * FSLTL HD 机模运行时姿态驱动（主驱动）。
 * 纯解析/通道辅助已拆到 aircraftPoseCore.js（P2-1），此处只保留驱动器。
 */
import {
  Matrix3,
  Matrix4,
  Quaternion,
  Cartesian3,
  TranslationRotationScale,
} from 'cesium';
import {
  buildRetargetMap,
  planFlapRetargetBases,
  resolveNode,
  parseAnimNodeName,
  isFlapChannel,
  isSlatChannel,
  isSpoilerChannel,
  isReverserChannel,
  steerTrackShape,
  isSteerChannel,
  classifySpinner,
  rotationAxisOf,
  maxTrackRotationDeg,
  matrixVsQuatDeg,
  clamp01,
  sampleTrack,
  SIMVAR_SELECTORS,
  STEER_FAMILY_BLOCKLIST,
  STEER_NODE_OVERRIDE,
  FAN_NODE_OVERRIDE,
  SPOILER_FAMILY_BLOCKLIST,
} from './aircraftPoseCore.js';
import { modelNodeName, modelNodeTransformToRoot } from './cesiumModelNodes.js';
import {
  gearNodeSafety,
  liftKindOfChannel,
  liftNodeSafety,
  spoilerNodeSafety,
  trackStartDeltaDeg,
  trackTranslationRangeM,
} from './poseSafety.js';

export { loadPoseMap } from './aircraftPoseCore.js';

/**
 * 从成品节点矩阵安全拆出 rest TRS。
 * MSFS 的显隐控制节点常带 0 缩放或镜像负缩放；直接把矩阵转四元数会得到
 * 非单位旋转，写入 Cesium 后会 updateFrustums 崩。这里先按列长拆缩放，
 * 负行列式时把 X 轴符号归给缩放，再用“去缩放后的正交矩阵”求旋转。
 */
function nodeRestFromMatrix(matrix) {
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
function quaternionAngleBetween(a, b) {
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
function rebaseToTarget(node, src, targetRest) {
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
 * 创建姿态驱动器。model 必须已 ready 且 GLB 由 --keep-nodes 转换。
 * 缺失节点自动跳过（轻量档/减面变体兼容）。
 */
export function createPoseDriver(model, poseMap, options = {}) {
  const {
    skipFlaps = false,
    skipLiftDevices = false,
    family = '',
    liftGroups = null,
  } = options;
  // 官方 GLB 用通用名承载的升力面通道：name -> 'flaps' | 'slats'。
  // 这些通道里的节点已经是带四元数的铰链 pivot（部分为蒙皮骨），只是名字
  // 不含 flap/slat；不能再让 onGround 整组驱动，否则地面即全展。
  const liftAlias = new Map();
  for (const name of liftGroups?.flaps || []) liftAlias.set(name, 'flaps');
  for (const name of liftGroups?.slats || []) liftAlias.set(name, 'slats');
  const isFlapName = (name) =>
    liftAlias.get(name) === 'flaps' || isFlapChannel(name);
  const isSlatName = (name) =>
    liftAlias.get(name) === 'slats' || isSlatChannel(name);
  // FSLTL 的起落架通道名并不统一：GEAR、GEAR_CENTER、SIM_GEAR、
  // LANDING_GEAR 都有。只按 /gear/ 识别，避免把 "gear" 之外的门/翼面误并。
  const isGearChannel = (name) => /gear/i.test(String(name || ''));
  const steerBlocked = STEER_FAMILY_BLOCKLIST.has(String(family).toLowerCase());
  const retarget = buildRetargetMap(model, poseMap);
  const flapBases = planFlapRetargetBases(model, poseMap);
  const anims = [];
  // 襟翼逐节点过滤的诊断：被剔除的源节点（作动筒/摇臂）与最终绑定数。
  const flapDropped = [];
  let flapBound = 0;
  // 其中节点名自身含 flap 的（真襟翼/后缘件）。flapBound 会把 FSLTL 塞进
  // FLAPS 通道的杂件（DH8C 的 RADIO_HEIGHT_02、B734 的 SIM_ON_GROUND_03 等）
  // 一并算进去，验收看「这个族到底有没有襟翼在动」要用 flapPartsBound。
  // 用 /flap/i 而不是 /FLAPS/i：E75L 是 "DOUBLE INBOARD FLAP LEFT1"、
  // SF34 是 "flap.left.001"、CRJX 是 "flap_traf_026"，都不含 FLAPS 字样。
  let flapPartsBound = 0;
  let slatBound = 0;
  let slatPartsBound = 0;
  // 其中不是同名命中、而是靠后缀模糊匹配绑上的（同一后缀可能有几十个候选，
  // 等于按顺序猜）。b744 的 FLAPS_left 有 4 个走这条，验收要看这个数。
  let flapFuzzy = 0;
  // 轮/桨通道整条绑不上时的诊断（验收用）
  const poseDropped = [];
  // 同一成品节点被多条动画同时驱动时，低优先级通道必须让位；否则后执行的
  // SIM_ON_GROUND / 杂项通道会覆盖起落架/襟翼矩阵，造成“明明收上却偏转”。
  const conflictDropped = [];
  for (const [name, def] of Object.entries(poseMap.anims || {})) {
    const nodes = [];
    // FSLTL 的襟翼/缝翼轨道以 MSFS 源模型为基准，转成 Cesium ModelNode 后
    // 缺少滑轨/作动筒，也没有 FLAP_PIVOT_* 铰链元数据；任何平移/绕节点原点
    // 的旋转都会把面板拉离机翼（A332/B788/B789 顶视实测长条悬空）。近景
    // 跟随态默认冻结这两组升力装置在成品 rest，优先保证结构完整；起落架、
    // 扰流板、反推、舱门、风扇等其余通道照常驱动。
    if (skipLiftDevices && (isFlapName(name) || isSlatName(name))) continue;
    // 已挂铰链 meta 的机型由 flapDriver 接管襟翼，pose 不再绑（避免双重驱动）。
    if (skipFlaps && isFlapName(name)) continue;
    // FLAPS 走 retarget 的前提是「变体组节点数逐位相等」（planFlapRetargetBases）；
    // 作动筒由下面的逐节点过滤剔除，不参与该判定。
    // 基名必须用节点名解析：动画名本身以 custom_anim_ 开头，直接解析会多切一段。
    const sampleNode = def.nodes ? Object.keys(def.nodes)[0] : undefined;
    const flapBase = sampleNode ? parseAnimNodeName(sampleNode).base : null;
    const useRetarget =
      /GEAR|(^|_)gear|N1_/i.test(name) ||
      (isFlapName(name) && flapBase !== null && flapBases.has(flapBase));
    const used = new Set();
    // 襟翼组：按源轨道的“相对首帧增量”逐节点过滤，>90° 视为作动筒/摇臂
    // （B789 node31/32 132.6°、B788 node50/51 132.6°），两条路径（retarget /
    // 精确名）都生效。过滤不重排配对索引，只丢该节点自身。
    // 升力面组（襟翼 + 缝翼）：按源轨道相对首帧的行程逐节点过滤。>90°
    // 基本不是翼面，而是作动筒/摇臂/整组机翼（B789 node31/32 132.6°、
    // B788 node50/51 132.6°、A306/B744 的 SLATS 107–124°）。
    const liftKind = liftKindOfChannel(name);
    const isLiftAnim = liftKind !== null;
    for (const [nodeName, nd] of Object.entries(def.nodes)) {
      if (isLiftAnim) {
        const rot = maxTrackRotationDeg(nd.tracks);
        const verdict = liftNodeSafety(liftKind, rot, 0);
        if (!verdict.safe) {
          flapDropped.push({
            anim: name,
            node: nodeName,
            deg: Number(rot.toFixed(1)),
            reason: verdict.reason === 'travel' ? 'travel' : 'bad-travel',
            lift: liftKind,
          });
          continue;
        }
      }
      let node;
      let prodName;
      let fuzzy = false;
      if (useRetarget) {
        prodName = retarget.get(nodeName);
        if (prodName) node = model.getNode(prodName);
        // retarget 只覆盖 min(源,成品) 那一段变体组，覆盖不到的（md11f 的
        // node107/node182）会在这里静默消失；退回精确名匹配，别再丢一次。
        if (!node) {
          const resolved = resolveNode(model, nodeName, used);
          if (resolved) {
            prodName = resolved.name;
            node = resolved.node;
            used.add(prodName);
            fuzzy = prodName !== nodeName;
          }
        }
      } else {
        const resolved = resolveNode(model, nodeName, used);
        if (resolved) {
          prodName = resolved.name;
          node = resolved.node;
          used.add(prodName);
          fuzzy = prodName !== nodeName;
        }
      }
      if (!node) {
        if (isLiftAnim)
          flapDropped.push({
            anim: name,
            node: nodeName,
            reason: 'noNode',
            lift: liftKind,
          });
        continue;
      }
      if (isLiftAnim) {
        // 静止朝向校验：applyNode 写的是源节点绝对 TRS，成品 rest 与源 rest
        // 差得多时（A332 实测 6 对约 90°），一拖襟翼整块会被拽到源朝向，
        // 表现为常驻错位而不是动画。襟翼 >10°、缝翼 >15° 判为不可用。
        const delta = matrixVsQuatDeg(node.matrix, nd.rest && nd.rest.r);
        const verdict = liftNodeSafety(liftKind, 0, delta);
        if (!verdict.safe) {
          flapDropped.push({
            anim: name,
            node: nodeName,
            deg: Number(delta.toFixed(1)),
            reason: 'rest',
            lift: liftKind,
          });
          continue;
        }
        if (liftKind === 'flaps') {
          flapBound += 1;
          if (fuzzy) flapFuzzy += 1;
          if (/flap/i.test(nodeName)) flapPartsBound += 1;
        } else {
          slatBound += 1;
          if (/slat/i.test(nodeName)) slatPartsBound += 1;
        }
      }
      const targetRest = nodeRestFromMatrix(node.matrix);
      if (!targetRest) {
        poseDropped.push({
          anim: name,
          node: nodeName,
          reason: 'rest-scale-zero',
        });
        continue;
      }
      // 错配零件的静止朝向差通常 60°~180°；重定基只能修正基准，救不了错误
      // 转轴。起落架/襟翼/扰流板遇到这种节点宁可冻结在该节点 rest，也不驱动。
      const sr = nd.rest?.r || [0, 0, 0, 1];
      const restAngle =
        quaternionAngleBetween(
          Quaternion.unpack(sr, 0, new Quaternion()),
          Quaternion.unpack(targetRest.r, 0, new Quaternion()),
        ) *
        (180 / Math.PI);
      const liftLike =
        isGearChannel(name) ||
        isFlapName(name) ||
        isSlatName(name) ||
        isSpoilerChannel(name);
      if (liftLike && restAngle > 15) {
        poseDropped.push({
          anim: name,
          node: nodeName,
          reason: 'rest-rotation',
          deg: Number(restAngle.toFixed(1)),
        });
        continue;
      }
      // R7：扰流板和起落架的源轨道也可能绑到整块翼面/舱门/起落架支架上。
      // 不只看旋转，还要看相对首帧的最大平移；越界节点整条丢弃，宁可不动，
      // 也不让扰流板掀起整块机翼、起落架拖着舱门偏转。
      const travelDeg = maxTrackRotationDeg(nd.tracks);
      const travelM = trackTranslationRangeM(nd.tracks);
      if (isSpoilerChannel(name)) {
        const startDelta = trackStartDeltaDeg(nd.tracks, nd.rest?.r);
        if (startDelta != null && startDelta > 10) {
          poseDropped.push({
            anim: name,
            node: nodeName,
            reason: 'spoiler-start',
            deg: Number(startDelta.toFixed(1)),
          });
          continue;
        }
        const verdict = spoilerNodeSafety(travelDeg, travelM);
        if (!verdict.safe) {
          poseDropped.push({
            anim: name,
            node: nodeName,
            reason: 'spoiler-' + verdict.reason,
            deg: Number(travelDeg.toFixed(1)),
            translateM: Number(travelM.toFixed(2)),
          });
          continue;
        }
      }
      if (isGearChannel(name)) {
        const verdict = gearNodeSafety(travelDeg, travelM, restAngle);
        if (!verdict.safe) {
          poseDropped.push({
            anim: name,
            node: nodeName,
            reason: 'gear-' + verdict.reason,
            deg: Number(travelDeg.toFixed(1)),
            translateM: Number(travelM.toFixed(2)),
          });
          continue;
        }
      }
      nodes.push(
        rebaseToTarget(
          node,
          {
            node,
            rest: nd.rest,
            tracks: nd.tracks,
            srcName: nodeName,
          },
          targetRest,
        ),
      );
    }
    if (nodes.length) {
      // 绑错节点的纠正：把绝对四元数换成「目标 rest × (源 rest⁻¹ × 该帧)」的增量，
      // 保证初始姿态不动，只接管增量旋转。
      const rebaseOnto = (src, target, conjugate = false) => {
        const rot = src.tracks && src.tracks.rotation;
        if (!rot || !rot.keys || rot.keys.length < 2) return null;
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
      };
      // 风扇空节点 → 真实风扇盘（e290）。不能搬源轨道：源轴是发动机局部 Z，
      // 而 FanBlades 盘面法线是局部 X（实测引用顶点包围盒 0.163×1.981×1.981，
      // X 最薄），搬过来会像翻硬币。这里按盘面法线自造一条 360° 旋转轨道，
      // 四段关键帧避免 slerp 在 360° 处退化。
      const fanMap = FAN_NODE_OVERRIDE.get(String(family).toLowerCase());
      if (fanMap) {
        for (let i = 0; i < nodes.length; i += 1) {
          const tgtName = fanMap.get(nodes[i].srcName);
          if (!tgtName) continue;
          const tgt = model.getNode(tgtName);
          if (!tgt) continue;
          const tgtRest = nodeRestFromMatrix(tgt.matrix);
          if (!tgtRest) continue;
          const tgtQ = Quaternion.unpack(tgtRest.r, 0, new Quaternion());
          const axis = new Cartesian3(1, 0, 0);
          const tmax = def.tmax || 1;
          const SEG = 4;
          const keys = [];
          for (let s = 0; s <= SEG; s += 1) {
            const step = Quaternion.fromAxisAngle(
              axis,
              (s / SEG) * Math.PI * 2,
              new Quaternion(),
            );
            const q = Quaternion.multiply(tgtQ, step, new Quaternion());
            keys.push([(s / SEG) * tmax, q.x, q.y, q.z, q.w]);
          }
          nodes[i] = {
            node: tgt,
            rest: tgtRest,
            tracks: { ...nodes[i].tracks, rotation: { keys } },
            srcName: nodes[i].srcName,
          };
        }
      }
      // 绑错转向节点的纠正（e290）
      const ovName = isSteerChannel(name)
        ? STEER_NODE_OVERRIDE.get(String(family).toLowerCase())
        : null;
      const ovNode =
        ovName && nodes.length === 1 ? model.getNode(ovName) : null;
      if (ovNode) {
        const reb = rebaseOnto(nodes[0], ovNode);
        if (reb) nodes[0] = reb;
      }
      const anim = { name, tmax: def.tmax, nodes };
      if (isSteerChannel(name)) {
        const sh = steerTrackShape(anim);
        // 族级黑名单优先于轨道门禁：形状算出来是合法的也要拦，问题在绑错节点。
        if (steerBlocked) {
          sh.disabled = true;
          sh.disabledReason = 'family-blocklist';
        }
        anim.steerShape = sh;
      }
      anims.push(anim);
    } else if (/wheel|tire/i.test(name)) {
      poseDropped.push({
        anim: name,
        src: Object.keys(def.nodes || {}).slice(0, 3),
        sample: sampleNode
          ? { res: !!resolveNode(model, sampleNode, new Set()) }
          : null,
      });
    }
  }
  const byName = new Map(anims.map((a) => [a.name, a]));

  // 同一成品节点只能由一个语义通道拥有。优先级按物理关键性：
  // gear > flaps > slats > spoiler > reverser > steer > doors/wing/onGround。
  // 否则 onGround 等通道会在 setState 后执行并抹掉 gear/flap 的矩阵。
  const posePriority = (name) => {
    if (isGearChannel(name)) return 7;
    if (isFlapName(name)) return 6;
    if (isSlatName(name)) return 5;
    if (isSpoilerChannel(name)) return 4;
    if (isReverserChannel(name)) return 3;
    if (isSteerChannel(name)) return 2;
    return 1;
  };
  const claimedPoseNodes = new Map();
  for (const a of [...anims].sort(
    (x, y) => posePriority(y.name) - posePriority(x.name),
  )) {
    const kept = [];
    for (const nd of a.nodes) {
      const owner = claimedPoseNodes.get(nd.node);
      if (owner) {
        conflictDropped.push({
          anim: a.name,
          node: modelNodeName(nd.node),
          owner,
          priority: posePriority(a.name),
        });
        continue;
      }
      claimedPoseNodes.set(nd.node, a.name);
      kept.push(nd);
    }
    a.nodes = kept;
  }

  // 扰流板/反推通道（状态量驱动，见 SPOILER_SELECTORS 注释）
  const spoilerAnims = SPOILER_FAMILY_BLOCKLIST.has(
    String(family).toLowerCase(),
  )
    ? []
    : anims.filter((a) => isSpoilerChannel(a.name));
  const reverserAnims = anims.filter((a) => isReverserChannel(a.name));

  const t3 = new Cartesian3();
  const q4 = new Quaternion();
  const s3 = new Cartesian3(1, 1, 1);
  const trs = new TranslationRotationScale();

  function applyNode(nd, t) {
    const { tracks, rest } = nd;
    const tv = tracks.translation
      ? sampleTrack(tracks.translation, t, false, [0, 0, 0])
      : rest.t;
    const rv = tracks.rotation
      ? sampleTrack(tracks.rotation, t, true, q4)
      : Quaternion.unpack(rest.r, 0, q4);
    const sv = tracks.scale
      ? sampleTrack(tracks.scale, t, false, [1, 1, 1])
      : rest.s;
    Cartesian3.fromArray(tv, 0, t3);
    Cartesian3.fromArray(sv, 0, s3);
    trs.translation = t3;
    trs.rotation = rv;
    trs.scale = s3;
    nd.node.matrix = Matrix4.fromTranslationRotationScale(trs, nd.node.matrix);
  }

  function applyAnim(anim, norm) {
    const t = clamp01(norm) * anim.tmax;
    for (const nd of anim.nodes) applyNode(nd, t);
  }

  /** 直接按归一化值驱动任意一条烘焙动画（0..1 -> 0..tmax） */
  function setAnim(name, norm) {
    const a = byName.get(name);
    if (a) applyAnim(a, norm);
  }

  /**
   * 验收用：只驱动升力面（襟翼+缝翼）。
   * 这些通道本身就是官方 GLB 的铰链 pivot 轨道，不另写矩阵。
   */
  function setLiftPercent(percent) {
    const p = Math.min(1, Math.max(0, Number(percent) || 0));
    applyGroup('flaps', p);
    applyGroup('slats', p);
  }

  /** 验收用：当前升力面节点矩阵快照（去重，按动画顺序）。 */
  function liftSnapshot() {
    const seen = new Set();
    const out = [];
    for (const a of anims) {
      if (!matchGroup('flaps', a.name) && !matchGroup('slats', a.name))
        continue;
      for (const nd of a.nodes) {
        if (seen.has(nd.node)) continue;
        seen.add(nd.node);
        out.push({
          node: nd.srcName || modelNodeName(nd.node),
          matrix: Array.from(nd.node.matrix || []),
        });
      }
    }
    return out;
  }

  /** 验收用：起落架节点在模型根空间的实际位置，用来判定 gear 极性。 */
  function gearNodePositions() {
    const out = [];
    const seen = new Set();
    for (const a of anims) {
      if (!matchGroup('gear', a.name)) continue;
      for (const nd of a.nodes) {
        if (seen.has(nd.node)) continue;
        seen.add(nd.node);
        const m = modelNodeTransformToRoot(nd.node);
        const p = m ? Matrix4.getTranslation(m, new Cartesian3()) : null;
        out.push({
          node: nd.srcName || modelNodeName(nd.node),
          anim: a.name,
          pos: p
            ? [
                Number(p.x.toFixed(3)),
                Number(p.y.toFixed(3)),
                Number(p.z.toFixed(3)),
              ]
            : null,
        });
      }
    }
    return out;
  }

  /** 语义组是否命中某条动画名（选择器可以是正则数组，也可以是谓词） */
  function matchGroup(key, name) {
    // 通用名升力通道只归 flaps/slats，绝不能同时落进 onGround，
    // 否则地面状态会把它们整组展到 100%，襟翼收放失效。
    const alias = liftAlias.get(name);
    if (alias) return alias === key;
    const sel = SIMVAR_SELECTORS[key];
    if (!sel) return false;
    return typeof sel === 'function'
      ? sel(name)
      : sel.some((re) => re.test(name));
  }

  /** 按语义组批量驱动（匹配 poses 中实际存在的动画名，跨机型通用） */
  function applyGroup(key, norm) {
    for (const a of anims) if (matchGroup(key, a.name)) applyAnim(a, norm);
  }

  /** 按语义组驱动 simvar 原始值（每条动画按自己的 tmax 归一） */
  function applyGroupRaw(key, raw) {
    for (const a of anims)
      if (matchGroup(key, a.name)) applyAnim(a, raw / (a.tmax || 1));
  }

  /**
   * 高层状态接口（归一化）：
   *   gear 0=收上 1=放下；flaps 0..1；onGround bool；
   *   altAglM 离地高度（米）；steer -1..1（前轮转向，0 中立）；
   *   spoiler 0..1（扰流板/减速板）；reverser 0..1（反推）
   */
  function setState({
    gear = 1,
    flaps = 0,
    slats = null,
    doors = 0,
    wingFlex = null,
    onGround = true,
    altAglM = 0,
    steer = 0,
    spoiler = 0,
    reverser = 0,
    skipFlaps = false,
  } = {}) {
    applyGroup('gear', gear);
    if (!skipFlaps) applyGroup('flaps', flaps);
    // 缝翼独立通道，默认与襟翼联动；显式传 slats 可单独驱动（验证台用）。
    // 不受 skipFlaps 影响：襟翼交给铰链驱动时，前缘缝翼仍需跟随襟翼手柄。
    applyGroup('slats', slats === null ? flaps : slats);
    // 舱门/货舱门：0 关、1 全开；无门通道的机型自动跳过。
    applyGroup('doors', doors);
    // 机翼弯曲：不传时按空中/地面自动判定（地面下垂、空中上拱）。
    applyGroup('wingFlex', wingFlex === null ? (onGround ? 0 : 1) : wingFlex);
    // 不再驱动 FSLTL 的 SIM_ON_GROUND_* 通道。它们不是简单的“地面压缩”：
    // B738 的 ON_GROUND_03 恰好绑定 node36–47，A20N 的 ON_GROUND_03/06
    // 绑定 node31/85/86——这些都是铰链襟翼 pivot。空气里把 onGround 设 0
    // 会把铰链襟翼写回 rest，和 flapDriver 每帧抢同一个 ModelNode.matrix，
    // 造成后缘锯齿、镂空；地面设 1 更会把整组翼面拉到另一套姿态。
    // 起落架/襟翼/舱门已经由显式状态量驱动，onGround 只保留给姿态层判定。
    // applyGroup('onGround', onGround ? 1 : 0);
    // Asobo 导出器把 simvar 原值映射为动画时间，tmax 即各自满量程
    applyGroupRaw('altAgl', altAglM * 3.28084);
    // 前轮转向（语义见 STEER_SELECTORS / steerTrackShape）。
    // posNorm/negNorm 是轨道上实测到 ±45° 所需的归一偏移，天然适配非匀速轨道；
    // loop 轨道按圈环绕，span 轨道夹紧到端点。
    for (const a of anims) {
      const sh = a.steerShape;
      if (!sh || sh.disabled) continue;
      const s = Math.max(-1, Math.min(1, steer));
      const off = s >= 0 ? s * sh.posNorm : s * sh.negNorm;
      let norm;
      if (sh.mode === 'loop') {
        norm = (((sh.neutral + off) % 1) + 1) % 1;
      } else {
        norm = clamp01(sh.neutral + off);
      }
      const t = sh.t0 + norm * (sh.t1 - sh.t0);
      for (const nd of a.nodes) applyNode(nd, t);
    }
    // 扰流板/反推：0..1 直接映射整条轨道（t=0 收上、t=tmax 全展，实测各族单调）。
    for (const a of spoilerAnims) applyAnim(a, spoiler);
    for (const a of reverserAnims) applyAnim(a, reverser);
  }

  // 持续旋转类：相位循环采样（关键帧每 5 单位一帧，slerp 无简并）。
  // 按节点名分类；同一动画里混有静止/慢车变体时只转动候选叶片节点。
  // 一个节点只交给一条轨道（blur 与 slow 变体常指向同一节点，叠加会双倍转速）。
  const spinners = [];
  const claimedNodes = new Set();
  const spinnerDropped = [];
  for (const a of anims) {
    const nodes = [];
    for (const nd of a.nodes) {
      if (claimedNodes.has(nd.node)) {
        if (/wheel|tire/i.test(a.name))
          spinnerDropped.push({
            anim: a.name,
            node: modelNodeName(nd.node),
            why: 'claimed',
          });
        continue;
      }
      const nodeName = modelNodeName(nd.node);
      const kind = classifySpinner(a.name, nodeName);
      if (kind) {
        nodes.push({ ...nd, spinnerKind: kind });
        claimedNodes.add(nd.node);
      } else if (/wheel|tire/i.test(a.name)) {
        spinnerDropped.push({
          anim: a.name,
          node: nodeName,
          why: 'class-none',
        });
      }
    }
    if (nodes.length) {
      // 轨道自带时间窗口（很多族把滚动关键帧放在 tmax 的后半段，如 bcs1/e290
      // 4.1667→8.3333、e75l 8.3333→12.5、at75 100→104.17）。相位必须映射到
      // 这个窗口，否则 0.5 相位落进静止段，轮子看着不动。
      let t0 = 0;
      let t1 = a.tmax || 1;
      for (const nd of nodes) {
        const rk = nd.tracks && nd.tracks.rotation && nd.tracks.rotation.keys;
        if (rk && rk.length > 1) {
          t0 = rk[0][0];
          t1 = rk[rk.length - 1][0];
          break;
        }
      }
      spinners.push({
        name: a.name,
        kind: nodes[0].spinnerKind,
        nodes,
        phase: 0,
        t0,
        t1: t1 > t0 ? t1 : t0 + 1,
        slow: /slow|still/i.test(a.name),
      });
    }
  }
  // 同 kind 既有快转又有慢车变体时只留快转，避免两套轨道各转各的。
  for (const kind of new Set(spinners.map((s) => s.kind))) {
    if (spinners.some((s) => s.kind === kind && !s.slow)) {
      for (let i = spinners.length - 1; i >= 0; i--) {
        if (spinners[i].kind === kind && spinners[i].slow)
          spinners.splice(i, 1);
      }
    }
  }
  // 轮组通道里混着前轮转向/舱门节点时（同一 WHEEL_ROLL 组里个别节点绕竖直轴），
  // 按族的多数轴过滤：只保留与主导轴一致的节点，避免转向件被按滚动轨道转 180° 甩出。
  {
    const tires = spinners.filter((s) => s.kind === 'tire');
    const votes = [0, 0, 0];
    for (const sp of tires) {
      for (const nd of sp.nodes) {
        const ax = rotationAxisOf(nd);
        if (!ax) continue;
        const [x, y, z] = ax.map(Math.abs);
        if (x >= y && x >= z) votes[0] += 1;
        else if (y >= z) votes[1] += 1;
        else votes[2] += 1;
      }
    }
    const dom = votes.indexOf(Math.max(...votes));
    for (const sp of tires) {
      sp.nodes = sp.nodes.filter((nd) => {
        const ax = rotationAxisOf(nd);
        return !!ax && Math.abs(ax[dom]) > 0.7;
      });
    }
    for (let i = spinners.length - 1; i >= 0; i -= 1) {
      if (!spinners[i].nodes.length) spinners.splice(i, 1);
    }
  }

  /**
   * 每帧调用（preUpdate）。n1 0..1 发动机转速比；groundSpeedMs 地速。
   * 风扇视觉转速取 n1*3 rps、螺旋桨 n1*5（真实转速会频闪混叠，此为可视化取值，
   * 非官方参数）；轮胎按地速/周长滚动，半径取 0.6 m（B789 主轮约 1.2 m 直径）。
   */
  function update(dt, { n1 = 0, groundSpeedMs = 0 } = {}) {
    for (const sp of spinners) {
      let rps;
      if (sp.kind === 'tire') rps = groundSpeedMs / (2 * Math.PI * 0.6);
      else if (sp.kind === 'prop') rps = n1 * 5;
      else rps = n1 * 3;
      if (rps <= 0) continue;
      sp.phase = (sp.phase + dt * rps) % 1;
      const anim = byName.get(sp.name);
      if (!anim) continue;
      const t = sp.t0 + sp.phase * (sp.t1 - sp.t0);
      for (const nd of sp.nodes) applyNode(nd, t);
    }
  }

  /** 恢复全部节点原始变换（官方：matrix 置 undefined 即还原） */
  function reset() {
    for (const a of anims) for (const nd of a.nodes) nd.node.matrix = undefined;
  }

  return {
    setAnim,
    setLiftPercent,
    liftSnapshot,
    gearNodePositions,
    setState,
    update,
    reset,
    get animNames() {
      return [...byName.keys()];
    },
    get nodeCount() {
      return anims.reduce((s, a) => s + a.nodes.length, 0);
    },
    get spinnerCount() {
      return spinners.reduce((s, sp) => s + sp.nodes.length, 0);
    },
    // 旋转类诊断：tire/fan/prop 各自绑定的通道数与节点数（验收脚本用）
    get spinnerStats() {
      const out = {
        tire: { anims: 0, nodes: 0 },
        fan: { anims: 0, nodes: 0 },
        prop: { anims: 0, nodes: 0 },
      };
      for (const sp of spinners) {
        if (!out[sp.kind]) continue;
        out[sp.kind].anims += 1;
        out[sp.kind].nodes += sp.nodes.length;
      }
      return out;
    },
    // 缝翼通道绑定情况（验收用）：实际命中多少条、挂了多少节点
    get flapChannels() {
      return anims
        .filter((a) => matchGroup('flaps', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    get slatChannels() {
      return anims
        .filter((a) => matchGroup('slats', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    /** 起落架通道绑定情况（验收用）。 */
    get gearChannels() {
      return anims
        .filter((a) => matchGroup('gear', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    // 舱门/货舱门通道绑定情况（验收用）
    get doorChannels() {
      return anims
        .filter((a) => matchGroup('doors', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    // 机翼弯曲通道绑定情况（验收用）
    get wingFlexChannels() {
      return anims
        .filter((a) => matchGroup('wingFlex', a.name))
        .map((a) => ({ name: a.name, nodes: a.nodes.length, tmax: a.tmax }));
    },
    // 每条旋转通道的明细：名称、类型、节点数、是否慢车兜底
    get spinnerNames() {
      return spinners.map((sp) => ({
        name: sp.name,
        kind: sp.kind,
        nodes: sp.nodes.length,
        slow: !!sp.slow,
      }));
    },
    // 旋转通道绑定的节点名（验收定位用；pos 为 glTF 模型空间坐标）
    get spinnerDetail() {
      return spinners.map((sp) => ({
        name: sp.name,
        kind: sp.kind,
        t0: sp.t0,
        t1: sp.t1,
        nodes: sp.nodes.map((nd) => {
          const m = modelNodeTransformToRoot(nd.node);
          const p = m ? Matrix4.getTranslation(m, new Cartesian3()) : null;
          return {
            name: modelNodeName(nd.node),
            pos: p
              ? [
                  Number(p.x.toFixed(2)),
                  Number(p.y.toFixed(2)),
                  Number(p.z.toFixed(2)),
                ]
              : null,
          };
        }),
      }));
    },
    // 扰流板/反推通道明细（验收用）
    get spoilerChannels() {
      return spoilerAnims.map((a) => ({ name: a.name, nodes: a.nodes.length }));
    },
    get reverserChannels() {
      return reverserAnims.map((a) => ({
        name: a.name,
        nodes: a.nodes.length,
      }));
    },
    // 转向通道明细：模式（loop/span）与轨道时间窗（验收用）
    get steerShapes() {
      return anims
        .filter((a) => a.steerShape)
        .map((a) => ({
          name: a.name,
          mode: a.steerShape.mode,
          t0: a.steerShape.t0,
          t1: a.steerShape.t1,
          nodes: a.nodes.length,
          neutral: a.steerShape.neutral,
          posNorm: a.steerShape.posNorm,
          negNorm: a.steerShape.negNorm,
          restGapDeg: a.steerShape.restGapDeg,
          disabled: a.steerShape.disabled,
          disabledReason: a.steerShape.disabledReason || null,
        }));
    },
    get poseDropped() {
      return poseDropped;
    },
    get conflictDropped() {
      return conflictDropped;
    },
    // 襟翼诊断：被剔除的作动筒节点、实际绑定数（验收脚本用）
    get flapDropped() {
      return flapDropped;
    },
    get flapBound() {
      return flapBound;
    },
    // 上者中节点名自带 FLAPS 的部分，即真正的襟翼/后缘件
    get flapPartsBound() {
      return flapPartsBound;
    },
    get slatBound() {
      return slatBound;
    },
    get slatPartsBound() {
      return slatPartsBound;
    },
    // 上者中靠后缀模糊匹配（非同名）绑上的部分
    get flapFuzzy() {
      return flapFuzzy;
    },
  };
}

/**
 * 内置 glTF 动画驱动（a388 涂装专用）。
 *
 * a388 的 baked 涂装 GLB 自带 17 条 glTF 动画（libxplanemp/*），直接给
 * ModelNode.matrix 写绝对 TRS 会打坏 Cesium 的包围球（updateFrustums 抛
 * "Invalid array length"）；改用 Cesium 官方 ModelAnimationCollection：
 * 每条动画用 animationTime 回调把归一化状态映射成局部时间，不碰节点矩阵。
 *
 * 官方依据：Cesium ModelAnimation.animationTime / ModelAnimationCollection.add。
 */
export function createBuiltinAnimDriver(model, options = {}) {
  const {
    skipFlaps = false,
    skipLiftDevices = false,
    family = '',
    freezeLiftPercent = false,
  } = options;
  const state = {
    gear: 1,
    flaps: 0,
    slats: 0,
    spoiler: 0,
    reverser: 0,
    doors: 0,
  };
  const names =
    model?.sceneGraph?.components?.animations?.map((a) => a.name) || [];
  // Cesium 的 ModelAnimationCollection.update 默认要求 frameState.time 变化才会
  // 重新求值（animateWhilePaused=false）；FlightWeb 的演示/回放时钟是暂停的，
  // 不打开这个开关时 animationTime 回调只在第一帧被采样一次，之后起落架/襟翼
  // /反推全部冻结（R25 实测：flapsOverride 0→1 节点矩阵完全不变）。打开后
  // 暂停态也逐帧按回调返回值求值。
  if (model?.activeAnimations) model.activeAnimations.animateWhilePaused = true;
  const targets = new Map();
  const added = [];
  const targetFor = (name) => {
    // 某些 baked 涂装的静止节点本身是破损姿态，只有内置动画 t=0 才是完整机翼；
    // 这类家族保留动画通道但把百分比钉在 0，避免绕开动画后露出默认破面。
    if (freezeLiftPercent && (isFlapChannel(name) || isSlatChannel(name)))
      return 0;
    if (isFlapChannel(name)) return state.flaps;
    if (isSlatChannel(name)) return state.slats;
    if (/speed_brake|spoiler/i.test(name)) return state.spoiler;
    if (/reverser/i.test(name)) return state.reverser;
    if (/door/i.test(name)) return state.doors;
    // 涂装的 gear_ratio：0=放下、1=收起（与运行时 gear 语义相反）。
    if (/gear_ratio|gear_deflection|tire_vertical/i.test(name))
      return 1 - state.gear;
    if (/tire_rotation|nws|yoke|engine_rotation/i.test(name)) return 0;
    return 0;
  };
  for (const name of names) {
    if (skipLiftDevices && (isFlapChannel(name) || isSlatChannel(name)))
      continue;
    if (skipFlaps && isFlapChannel(name)) continue;
    targets.set(name, 0);
    try {
      added.push(
        model.activeAnimations.add({
          name,
          animationTime: () => targets.get(name) ?? 0,
        }),
      );
    } catch {
      // 同名动画缺失时跳过，不影响其余通道
    }
  }
  function setState({
    gear = 1,
    flaps = 0,
    slats = null,
    doors = 0,
    spoiler = 0,
    reverser = 0,
  } = {}) {
    state.gear = clamp01(gear);
    state.flaps = clamp01(flaps);
    state.slats = clamp01(slats === null ? flaps : slats);
    state.doors = clamp01(doors);
    state.spoiler = clamp01(spoiler);
    state.reverser = clamp01(reverser);
    for (const name of targets.keys()) targets.set(name, targetFor(name));
  }
  function reset() {
    for (const name of targets.keys()) targets.set(name, 0);
  }
  /** 验收/调试用：单独驱动升力面百分比（襟翼与缝翼联动）。 */
  function setLiftPercent(percent) {
    const p = clamp01(Number(percent) || 0);
    state.flaps = p;
    state.slats = p;
    for (const name of targets.keys()) targets.set(name, targetFor(name));
  }
  /** 单条动画实际驱动的节点数（未注册成功 = 0，不虚报）。 */
  function nodesOf(name) {
    const a = added.find((x) => x.name === name);
    if (!a) return 0;
    return a.runtimeChannels?.length || 1;
  }
  return {
    setState,
    reset,
    setLiftPercent,
    update() {},
    get animNames() {
      return [...targets.keys()];
    },
    get liftChannels() {
      return [...targets.keys()]
        .filter((name) => isFlapChannel(name) || isSlatChannel(name))
        .map((name) => ({ name, target: targets.get(name) }));
    },
    // 与 createPoseDriver 同形的验收字段：让 trackedModelStats 对内置动画
    // 路线也能报出 flapBound/slatBound/flapChannelNames（R25 A388 涂装解冻）。
    // nodes 取 Cesium ModelAnimation.runtimeChannels 数量（一条 flap_ratio 动画
    // 实际带动 11 个转轴节点）；动画未注册成功时返回 0（不虚报），只有已注册
    // 但 Cesium 尚未暴露 runtimeChannels 时才退化为 1。
    get flapChannels() {
      return this.liftChannels
        .filter((c) => isFlapChannel(c.name))
        .map((c) => ({
          name: c.name,
          nodes: nodesOf(c.name),
          target: c.target,
        }));
    },
    get slatChannels() {
      return this.liftChannels
        .filter((c) => isSlatChannel(c.name))
        .map((c) => ({
          name: c.name,
          nodes: nodesOf(c.name),
          target: c.target,
        }));
    },
    get flapBound() {
      return this.flapChannels.length;
    },
    get slatBound() {
      return this.slatChannels.length;
    },
    get nodeCount() {
      return added.reduce(
        (n, a) => n + (a.runtimeChannels ? a.runtimeChannels.length : 0),
        0,
      );
    },
    get animationCount() {
      return added.length;
    },
    get builtin() {
      return true;
    },
    get family() {
      return family;
    },
  };
}

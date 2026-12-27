/**
 * FSLTL HD 机模运行时姿态驱动（主驱动）。
 * 纯解析/通道辅助已拆到 aircraftPoseCore.js（P2-1）；内置动画、重定基、
 * 旋转通道与诊断视图分别拆到 aircraftPoseBuiltin/Rebase/Spinners/Diagnostics。
 */
import {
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
import { modelNodeName } from './cesiumModelNodes.js';
import {
  gearNodeSafety,
  liftKindOfChannel,
  liftNodeSafety,
  spoilerNodeSafety,
  trackStartDeltaDeg,
  trackTranslationRangeM,
} from './poseSafety.js';
import {
  applyFanNodeOverrides,
  applySteerNodeOverride,
  nodeRestFromMatrix,
  quaternionAngleBetween,
  rebaseToTarget,
} from './aircraftPoseRebase.js';
import {
  buildPoseSpinners,
  updatePoseSpinners,
} from './aircraftPoseSpinners.js';
import { createPoseDiagnostics } from './aircraftPoseDiagnostics.js';

export { loadPoseMap } from './aircraftPoseCore.js';
export { createBuiltinAnimDriver } from './aircraftPoseBuiltin.js';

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
    gearHideNodes = null,
    spinnerPreferSlowKinds = null,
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
  let flapPartsBound = 0;
  let slatBound = 0;
  let slatPartsBound = 0;
  // 其中不是同名命中、而是靠后缀模糊匹配绑上的。
  let flapFuzzy = 0;
  // 轮/桨通道整条绑不上时的诊断（验收用）
  const poseDropped = [];
  // 同一成品节点被多条动画同时驱动时，低优先级通道必须让位。
  const conflictDropped = [];
  for (const [name, def] of Object.entries(poseMap.anims || {})) {
    const nodes = [];
    if (skipLiftDevices && (isFlapName(name) || isSlatName(name))) continue;
    // 已挂铰链 meta 的机型由 flapDriver 接管襟翼，pose 不再绑（避免双重驱动）。
    if (skipFlaps && isFlapName(name)) continue;
    const sampleNode = def.nodes ? Object.keys(def.nodes)[0] : undefined;
    const flapBase = sampleNode ? parseAnimNodeName(sampleNode).base : null;
    const useRetarget =
      /GEAR|(^|_)gear|N1_/i.test(name) ||
      (isFlapName(name) && flapBase !== null && flapBases.has(flapBase));
    const used = new Set();
    const liftKind = liftKindOfChannel(name, liftAlias);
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
      const rebased = rebaseToTarget(
        node,
        {
          node,
          rest: nd.rest,
          tracks: nd.tracks,
          srcName: nodeName,
        },
        targetRest,
      );
      if (isLiftAnim) {
        rebased._liftMeta = {
          kind: liftKind,
          fuzzy,
          isPart:
            liftKind === 'flaps'
              ? /flap/i.test(nodeName)
              : /slat/i.test(nodeName),
        };
      }
      nodes.push(rebased);
    }
    if (nodes.length) {
      applyFanNodeOverrides(model, nodes, family, def.tmax, FAN_NODE_OVERRIDE);
      applySteerNodeOverride(
        model,
        nodes,
        family,
        name,
        STEER_NODE_OVERRIDE,
        isSteerChannel,
      );
      const anim = { name, tmax: def.tmax, nodes };
      if (isSteerChannel(name)) {
        const sh = steerTrackShape(anim);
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
  for (const a of anims) {
    for (const nd of a.nodes) {
      const m = nd._liftMeta;
      if (!m) continue;
      if (m.kind === 'flaps') {
        flapBound += 1;
        if (m.fuzzy) flapFuzzy += 1;
        if (m.isPart) flapPartsBound += 1;
      } else {
        slatBound += 1;
        if (m.isPart) slatPartsBound += 1;
      }
    }
  }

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

  /** 验收用：只驱动升力面（襟翼+缝翼）。 */
  function setLiftPercent(percent) {
    const p = Math.min(1, Math.max(0, Number(percent) || 0));
    applyGroup('flaps', p);
    applyGroup('slats', p);
  }

  /** 语义组是否命中某条动画名（选择器可以是正则数组，也可以是谓词） */
  function matchGroup(key, name) {
    const alias = liftAlias.get(name);
    if (alias) return alias === key;
    const sel = SIMVAR_SELECTORS[key];
    if (!sel) return false;
    return typeof sel === 'function'
      ? sel(name)
      : sel.some((re) => re.test(name));
  }

  function applyGroup(key, norm) {
    for (const a of anims) if (matchGroup(key, a.name)) applyAnim(a, norm);
  }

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
    if (gearHide.length) {
      // 收轮过程保持可见，接近全收（gear→0）后整组隐藏；放轮一开始即恢复。
      const showGear = Number(gear) > 0.02;
      for (const node of gearHide) node.show = showGear;
    }
    if (!skipFlaps) applyGroup('flaps', flaps);
    applyGroup('slats', slats === null ? flaps : slats);
    applyGroup('doors', doors);
    applyGroup('wingFlex', wingFlex === null ? (onGround ? 0 : 1) : wingFlex);
    applyGroupRaw('altAgl', altAglM * 3.28084);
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
    for (const a of spoilerAnims) applyAnim(a, spoiler);
    for (const a of reverserAnims) applyAnim(a, reverser);
  }

  const spinnerOpts = spinnerPreferSlowKinds?.length
    ? { preferSlowKinds: spinnerPreferSlowKinds }
    : undefined;
  const { spinners, spinnerDropped } = buildPoseSpinners(anims, spinnerOpts);
  // 无起落架动画通道的机型（DHC6）：收轮态隐藏整组轮腿节点，放轮时恢复。
  const gearHide = [];
  for (const name of gearHideNodes || []) {
    const node = model.getNode?.(name);
    if (node) gearHide.push(node);
  }

  function update(dt, state = {}) {
    updatePoseSpinners(spinners, byName, dt, state, applyNode);
  }

  /** 恢复全部节点原始变换（官方：matrix 置 undefined 即还原） */
  function reset() {
    for (const a of anims) for (const nd of a.nodes) nd.node.matrix = undefined;
    for (const node of gearHide) node.show = true;
  }

  const diagnostics = createPoseDiagnostics({
    anims,
    byName,
    spinners,
    spoilerAnims,
    reverserAnims,
    matchGroup,
    poseDropped,
    conflictDropped,
    flapDropped,
    spinnerDropped,
    flapBound,
    flapPartsBound,
    slatBound,
    slatPartsBound,
    flapFuzzy,
  });

  return {
    setAnim,
    setLiftPercent,
    liftSnapshot: diagnostics.liftSnapshot,
    gearNodePositions: diagnostics.gearNodePositions,
    setState,
    update,
    reset,
    get animNames() {
      return diagnostics.animNames;
    },
    get nodeCount() {
      return diagnostics.nodeCount;
    },
    get gearHiddenCount() {
      return gearHide.length;
    },
    get spinnerCount() {
      return diagnostics.spinnerCount;
    },
    get spinnerStats() {
      return diagnostics.spinnerStats;
    },
    get flapChannels() {
      return diagnostics.flapChannels;
    },
    get slatChannels() {
      return diagnostics.slatChannels;
    },
    get gearChannels() {
      return diagnostics.gearChannels;
    },
    get doorChannels() {
      return diagnostics.doorChannels;
    },
    get wingFlexChannels() {
      return diagnostics.wingFlexChannels;
    },
    get spinnerNames() {
      return diagnostics.spinnerNames;
    },
    get spinnerDetail() {
      return diagnostics.spinnerDetail;
    },
    get spoilerChannels() {
      return diagnostics.spoilerChannels;
    },
    get reverserChannels() {
      return diagnostics.reverserChannels;
    },
    get steerShapes() {
      return diagnostics.steerShapes;
    },
    get poseDropped() {
      return diagnostics.poseDropped;
    },
    get conflictDropped() {
      return diagnostics.conflictDropped;
    },
    get spinnerDropped() {
      return diagnostics.spinnerDropped;
    },
    get flapDropped() {
      return diagnostics.flapDropped;
    },
    get flapBound() {
      return diagnostics.flapBound;
    },
    get flapPartsBound() {
      return diagnostics.flapPartsBound;
    },
    get slatBound() {
      return diagnostics.slatBound;
    },
    get slatPartsBound() {
      return diagnostics.slatPartsBound;
    },
    get flapFuzzy() {
      return diagnostics.flapFuzzy;
    },
  };
}

/**
 * 详情卡 3D 机模 —— FSLTL poses → 成品 GLB 节点的 retarget（纯函数）。
 *
 * 规则与 src/layers/flights/aircraftPoseCore.js 的 buildRetargetMap 保持一致：
 *   1. 运行时（成品）与源同名节点先一一锁定 —— gltfpack -kn 保留的节点名原样优先；
 *   2. 剩下的无同名节点按「语义基名 → 变体号升序 → 节点编号升序」逐位配对；
 *   3. 一个成品节点不会被第二个源节点重复认领。
 * 本文件刻意不复用 aircraftPoseCore.js（那份静态 import 了 Cesium，会把
 * Cesium 拖进 three 懒加载 chunk）；改这里的规则时必须同步改那边，两组
 * 单测（unit-pose-retarget / unit-flight-card-model）一起跑。
 */

/** 归一化到 [0,1]。 */
export function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/**
 * 解析 glTF 节点名里的动画语义（与 aircraftPoseCore.parseAnimNodeName 逐字一致）：
 *   node39_anim_c_gear                            -> base c_gear, variant null
 *   node22_anim_..._PERCENT_12                    -> base ..._PERCENT, variant 12
 *   node65_anim_..._GEAR_ANIMATION_POSITION_1_00  -> base ..._1, variant 0
 *
 * @param {string} nodeName
 * @returns {{semantic: string, base: string, variant: number|null, num: number}}
 */
export function parseAnimNodeName(nodeName) {
  const name = String(nodeName ?? '');
  const marker = '_anim_';
  const at = name.indexOf(marker);
  const semantic = at >= 0 ? name.slice(at + marker.length) : name;
  const m = semantic.match(/^(.*?)(?:_(\d+))?$/);
  const numMatch = name.match(/^node(\d+)/);
  return {
    semantic,
    base: m ? m[1] : semantic,
    variant: m && m[2] !== undefined ? Number(m[2]) : null,
    num: numMatch ? Number(numMatch[1]) : 0,
  };
}

function variantSort(a, b) {
  return (a ?? -1) - (b ?? -1);
}

function addToGroup(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

/**
 * 将 poses JSON 的源节点名重定向到成品 GLB 的运行时节点名。
 *
 * @param {string[]} runtimeNodeNames 成品 GLB 节点名列表（保持遍历顺序即可）。
 * @param {{anims?: Record<string, {nodes?: Record<string, unknown>}>}|null} poseMap
 * @returns {Map<string, string>} 源节点名 → 运行时节点名。
 */
export function buildPoseRetargetMap(runtimeNodeNames, poseMap) {
  const names = Array.isArray(runtimeNodeNames)
    ? runtimeNodeNames.filter((name) => typeof name === 'string' && name)
    : [];
  if (!names.length) return new Map();

  const runtimeByName = new Map(
    names.map((name) => [name, parseAnimNodeName(name)]),
  );
  const map = new Map();
  const claimedProd = new Set();

  for (const def of Object.values(poseMap?.anims || {})) {
    for (const nodeName of Object.keys(def?.nodes || {})) {
      if (runtimeByName.has(nodeName) && !claimedProd.has(nodeName)) {
        map.set(nodeName, nodeName);
        claimedProd.add(nodeName);
      }
    }
  }

  const unmatchedProd = names.filter((name) => !claimedProd.has(name));
  const prodByBase = new Map();
  for (const name of unmatchedProd) {
    const p = parseAnimNodeName(name);
    if (!prodByBase.has(p.base)) prodByBase.set(p.base, new Map());
    addToGroup(prodByBase.get(p.base), p.variant, { name, num: p.num });
  }

  const sourceByBase = new Map();
  for (const def of Object.values(poseMap?.anims || {})) {
    for (const nodeName of Object.keys(def?.nodes || {})) {
      if (map.has(nodeName)) continue;
      const p = parseAnimNodeName(nodeName);
      if (!sourceByBase.has(p.base)) sourceByBase.set(p.base, new Map());
      addToGroup(sourceByBase.get(p.base), p.variant, {
        nodeName,
        num: p.num,
      });
    }
  }

  for (const [base, sourceVariants] of sourceByBase) {
    const prodVariants = prodByBase.get(base);
    if (!prodVariants) continue;

    const sVariants = [...sourceVariants.keys()].sort(variantSort);
    const pVariants = [...prodVariants.keys()].sort(variantSort);
    for (let i = 0; i < sVariants.length && i < pVariants.length; i += 1) {
      const sourceNodes = sourceVariants
        .get(sVariants[i])
        .slice()
        .sort((a, b) => a.num - b.num);
      const prodNodes = prodVariants
        .get(pVariants[i])
        .slice()
        .sort((a, b) => a.num - b.num);
      const count = Math.min(sourceNodes.length, prodNodes.length);
      for (let j = 0; j < count; j += 1) {
        map.set(sourceNodes[j].nodeName, prodNodes[j].name);
        claimedProd.add(prodNodes[j].name);
      }
    }
  }
  return map;
}

function copyKey(key, isRotation) {
  return isRotation
    ? [key[1], key[2], key[3], key[4]]
    : [key[1], key[2], key[3]];
}

function slerpQuat(a, b, f) {
  let ax = a[0];
  let ay = a[1];
  let az = a[2];
  let aw = a[3];
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
    dot = -dot;
  }
  if (dot > 0.9995) {
    const x = ax + (bx - ax) * f;
    const y = ay + (by - ay) * f;
    const z = az + (bz - az) * f;
    const w = aw + (bw - aw) * f;
    const len = Math.hypot(x, y, z, w) || 1;
    return [x / len, y / len, z / len, w / len];
  }
  const theta = Math.acos(Math.min(1, dot));
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - f) * theta) / sinTheta;
  const wb = Math.sin(f * theta) / sinTheta;
  return [
    wa * ax + wb * bx,
    wa * ay + wb * by,
    wa * az + wb * bz,
    wa * aw + wb * bw,
  ];
}

/**
 * 在 LINEAR 关键帧表上采样：rotation 走 slerp，translation/scale 线性插值；
 * STEP 取前一个关键帧。键格式：[t, x, y, z] 或 [t, x, y, z, w]。
 *
 * @param {{keys?: number[][], interp?: string}|null} track
 * @param {number} t 关键帧时间（0..tmax）。
 * @param {boolean} isRotation
 * @returns {number[]|null} [x,y,z] 或 [x,y,z,w]；无关键帧返回 null。
 */
export function samplePoseTrack(track, t, isRotation) {
  const keys = track?.keys;
  if (!Array.isArray(keys) || keys.length === 0) return null;
  const first = keys[0];
  if (t <= first[0]) return copyKey(first, isRotation);
  const last = keys[keys.length - 1];
  if (t >= last[0]) return copyKey(last, isRotation);

  let lo = 1;
  let hi = keys.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid][0] < t) lo = mid + 1;
    else hi = mid;
  }
  const b = keys[lo];
  const a = keys[lo - 1];
  const span = b[0] - a[0];
  const f = track.interp === 'STEP' ? 0 : span > 0 ? (t - a[0]) / span : 0;
  if (isRotation) {
    return slerpQuat([a[1], a[2], a[3], a[4]], [b[1], b[2], b[3], b[4]], f);
  }
  return [
    a[1] + (b[1] - a[1]) * f,
    a[2] + (b[2] - a[2]) * f,
    a[3] + (b[3] - a[3]) * f,
  ];
}

/**
 * 把一条 poses 动画重定到运行时节点（能映射几条算几条）。
 *
 * @param {string[]} runtimeNodeNames 成品 GLB 节点名列表。
 * @param {{anims?: Record<string, {tmax?: number, nodes?: Record<string, any>}>}|null} poseMap
 * @param {string} animName
 * @param {Map<string, string>} [retargetMap] 可复用 buildPoseRetargetMap 的结果。
 * @returns {{animName: string, tmax: number, nodes: Array<{source: string, runtime: string, rest: any, tracks: any}>, unmapped: string[]}|null}
 */
export function retargetPoseAnimation(
  runtimeNodeNames,
  poseMap,
  animName,
  retargetMap = null,
) {
  const def = poseMap?.anims?.[animName];
  if (!def || !def.nodes) return null;
  const runtimeSet = new Set(
    Array.isArray(runtimeNodeNames) ? runtimeNodeNames : [],
  );
  const map = retargetMap || buildPoseRetargetMap(runtimeNodeNames, poseMap);
  const nodes = [];
  const unmapped = [];
  for (const [source, nd] of Object.entries(def.nodes)) {
    const runtime = map.get(source) || (runtimeSet.has(source) ? source : null);
    if (!runtime) {
      unmapped.push(source);
      continue;
    }
    nodes.push({
      source,
      runtime,
      rest: nd?.rest || null,
      tracks: nd?.tracks || {},
    });
  }
  const tmax = Number.isFinite(def.tmax) && def.tmax > 0 ? Number(def.tmax) : 1;
  return { animName, tmax, nodes, unmapped };
}

/**
 * 按归一化值（0..1）采样一条已 retarget 的动画，返回每个运行时节点的
 * 局部 TRS（绝对局部值，直接覆盖节点即可 —— 与 poses 文件说明一致）。
 *
 * @param {{tmax: number, nodes: Array<{runtime: string, rest: any, tracks: any}>}|null} plan
 * @param {number} value01 归一化值。
 * @returns {Array<{runtime: string, position: number[], quaternion: number[], scale: number[]}>}
 */
export function sampleRetargetedPose(plan, value01) {
  if (!plan || !Array.isArray(plan.nodes)) return [];
  const t = clamp01(value01) * plan.tmax;
  const out = [];
  for (const node of plan.nodes) {
    const rest = node.rest || {};
    const tracks = node.tracks || {};
    const restT = Array.isArray(rest.t) ? rest.t : [0, 0, 0];
    const restR = Array.isArray(rest.r) ? rest.r : [0, 0, 0, 1];
    const restS = Array.isArray(rest.s) ? rest.s : [1, 1, 1];
    out.push({
      runtime: node.runtime,
      position:
        samplePoseTrack(tracks.translation, t, false) || restT.slice(0, 3),
      quaternion:
        samplePoseTrack(tracks.rotation, t, true) || restR.slice(0, 4),
      scale: samplePoseTrack(tracks.scale, t, false) || restS.slice(0, 3),
    });
  }
  return out;
}

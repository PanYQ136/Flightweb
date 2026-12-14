/**
 * FSLTL HD 机模运行时姿态驱动。
 *
 * FSLTL 的 glTF 动画是 MSFS simvar 驱动的姿态映射（非时间轴片段），
 * 转换时动画被丢弃、节点名保留（gltfpack -kn），关键帧由 tools/bake-poses.mjs
 * 烘焙成 poses JSON。本模块按 simvar 归一化值采样关键帧，写 Cesium
 * ModelNode.matrix（官方 API，见 Cesium 文档 Model.getNode：
 * "used to modify a node's transform for animation outside of glTF animations"）。
 *
 * 用法：
 *   const poses = await loadPoseMap('/models/hd/b789.poses.json');
 *   const driver = createPoseDriver(model, poses);
 *   driver.setState({ gear: 1, flaps: 0.3, onGround: true, altAglM: 0 });
 *   viewer.scene.preUpdate.addEventListener((_, dt) => driver.update(dt, { n1: 0.8, groundSpeedMs: 60 }));
 */
import { Matrix3, Matrix4, Quaternion } from 'cesium';
import { listModelNodeNames } from './cesiumModelNodes.js';

const poseCache = new Map();

/** 加载并缓存姿态映射 JSON */
export async function loadPoseMap(url) {
  if (poseCache.has(url)) return poseCache.get(url);
  const p = fetch(url, { signal: AbortSignal.timeout(8000) }).then((r) => {
    if (!r.ok) throw new Error(`poses 加载失败 ${r.status}: ${url}`);
    return r.json();
  });
  poseCache.set(url, p);
  try {
    return await p;
  } catch (e) {
    poseCache.delete(url);
    throw e;
  }
}

/** 在 LINEAR 关键帧表上采样 t；rotation 走 slerp，其余线性插值 */
function sampleTrack(track, t, isRot, result) {
  const keys = track.keys;
  if (t <= keys[0][0]) return copyKey(keys[0], isRot, result);
  if (t >= keys[keys.length - 1][0])
    return copyKey(keys[keys.length - 1], isRot, result);
  let i = 1;
  while (keys[i][0] < t) i++;
  const a = keys[i - 1];
  const b = keys[i];
  const f = track.interp === 'STEP' ? 0 : (t - a[0]) / (b[0] - a[0]);
  if (isRot) {
    const qa = new Quaternion(a[1], a[2], a[3], a[4]);
    const qb = new Quaternion(b[1], b[2], b[3], b[4]);
    return Quaternion.slerp(qa, qb, f, result);
  }
  for (let c = 0; c < result.length; c++)
    result[c] = a[c + 1] + (b[c + 1] - a[c + 1]) * f;
  return result;
}

function copyKey(key, isRot, result) {
  if (isRot) return Quaternion.unpack(key, 1, result);
  for (let c = 0; c < result.length; c++) result[c] = key[c + 1];
  return result;
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * 解析 glTF 节点名里的动画语义：
 *   node39_anim_c_gear                    -> base c_gear, variant null
 *   node22_anim_..._PERCENT_12            -> base ..._PERCENT, variant 12
 *   node65_anim_..._GEAR_ANIMATION_POSITION_1_00 -> base ..._1, variant 0
 */
function parseAnimNodeName(nodeName) {
  const marker = '_anim_';
  const at = nodeName.indexOf(marker);
  const semantic = at >= 0 ? nodeName.slice(at + marker.length) : nodeName;
  const m = semantic.match(/^(.*?)(?:_(\d+))?$/);
  const numMatch = nodeName.match(/^node(\d+)/);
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
 * 将 poses JSON 的源节点重定向到成品 GLB 的节点。
 *
 * FSLTL 源 glTF 与 gltfpack 重打包后的 GLB 节点编号完全不同，且同一组动画
 * 可能整体后移一个变体号（源 _11 -> 成品 _12，源 _12 -> 成品 _13）。这里按
 * “语义基名 + 变体号排序 + 节点编号排序”做一一配对，而不是按节点名精确匹配；
 * 否则起落架/襟翼会拿到别的零件的轨道，表现为位置错乱或不运动。
 * 起落架（含主起落架 GEAR_ANIMATION_POSITION）依赖此映射修复位置。
 */
function buildRetargetMap(model, poseMap) {
  const runtimeNodeNames = listModelNodeNames(model);
  if (!runtimeNodeNames.length) return new Map();

  // 关键：gltfpack 只重排未命名节点，`-kn` 已保留的节点名必须原样优先。
  // 旧实现无条件按“基名 + 变体号 + 节点号”重排，导致 a306/a332/a343/a346/
  // a388/b772/bcs3 等 12 族把起落架 node71 配到 node70：静止姿态被写成
  // 隔壁零件的 90°~180° 朝向，运行时表现为起落架断裂、襟翼/扰流板炸开。
  // 成品里同名节点就是同一零件，先锁定同名对，剩下没有同名的才做变体重排。
  const runtimeByName = new Map(
    runtimeNodeNames.map((name) => [name, parseAnimNodeName(name)]),
  );
  const map = new Map();
  const claimedProd = new Set();
  for (const def of Object.values(poseMap.anims || {})) {
    for (const nodeName of Object.keys(def.nodes || {})) {
      if (runtimeByName.has(nodeName) && !claimedProd.has(nodeName)) {
        map.set(nodeName, nodeName);
        claimedProd.add(nodeName);
      }
    }
  }

  const unmatchedProd = runtimeNodeNames.filter(
    (name) => !claimedProd.has(name),
  );
  const prodByBase = new Map();
  for (const name of unmatchedProd) {
    const p = parseAnimNodeName(name);
    if (!prodByBase.has(p.base)) prodByBase.set(p.base, new Map());
    addToGroup(prodByBase.get(p.base), p.variant, { name, num: p.num });
  }

  const sourceByBase = new Map();
  for (const def of Object.values(poseMap.anims || {})) {
    for (const nodeName of Object.keys(def.nodes || {})) {
      if (map.has(nodeName)) continue;
      const p = parseAnimNodeName(nodeName);
      if (!sourceByBase.has(p.base)) sourceByBase.set(p.base, new Map());
      addToGroup(sourceByBase.get(p.base), p.variant, { nodeName, num: p.num });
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

/**
 * 旧版节点解析：按精确名 / `_anim_<semantic>` 后缀配对。
 * 襟翼等非起落架动画继续走这条路径，保持回退后的原 FSLTL 烘焙效果。
 */
function resolveNode(model, nodeName, used = new Set()) {
  const exact = model.getNode(nodeName);
  if (exact && !used.has(nodeName)) return { node: exact, name: nodeName };

  const marker = '_anim_';
  const at = nodeName.indexOf(marker);
  const semantic = at >= 0 ? nodeName.slice(at + marker.length) : nodeName;
  const runtimeNodeNames = listModelNodeNames(model);
  if (!runtimeNodeNames.length) return undefined;

  const candidates = [];
  const suffix = `_anim_${semantic}`;
  for (const name of runtimeNodeNames) {
    if (name === nodeName || name.endsWith(suffix) || name.endsWith(semantic)) {
      candidates.push(name);
    }
  }

  if (semantic.includes('GEAR_ANIMATION_POSITION')) {
    const base = semantic.replace(/_\d+$/, '');
    if (base !== semantic) {
      const re = new RegExp(
        `_anim_${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d+$`,
      );
      for (const name of runtimeNodeNames) {
        if (re.test(name)) candidates.push(name);
      }
    }
  }

  const picked = candidates.find((name) => !used.has(name));
  if (!picked) return undefined;
  return { node: model.getNode(picked), name: picked };
}

/**
 * simvar 语义 → 动画名匹配（跨机型通用）。
 * FSLTL 各机型的动画命名来自 Asobo 导出器，随飞机家族变化（B789 是
 * `custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_11`，A320 是
 * `custom_anim_TRAILING_EDGE_FLAPS_LEFT_PERCENT_11` + GEAR_ANIMATION_POSITION_1_02），
 * 故不写死全名，按语义正则匹配 poses 里实际存在的动画。
 */
/**
 * 一条通道是否属于襟翼：名含 flap，但排除 leading edge（缝翼）。
 * 不能只写 /FLAPS/i 或 /^flaps?$/i：FSLTL 各族命名并不统一——b744/b78x/md11f
 * 是 `FLAPS_left`，e170/e190 是 `edge_flap_left`，sf34 是 `flapLeft1` /
 * `flaps_extend`，su95 是 `r_flap_percent_key`；而 crj7 的
 * `LEADING_EDGE_FLAPS_*` 是缝翼，跟襟翼同步会前后缘一起动，必须排除。
 */
function isFlapChannel(name) {
  if (typeof name !== 'string' || !/flap/i.test(name)) return false;
  return !/leading[\s_-]?edge/i.test(name);
}

/**
 * 缝翼通道（前缘）：两套命名并存——SLATS（a306/b734/b744/b78x/bcs1/crjx/
 * e290/md11f/su95，su95 为 l_slat_percent_key）与 LEADING_EDGE_FLAPS（crj7）。
 * 与襟翼节点零重叠（逐族核对过），可独立驱动；默认跟随 flaps 同步收放。
 */
function isSlatChannel(name) {
  if (typeof name !== 'string') return false;
  return /slat/i.test(name) || /leading[\s_-]?edge/i.test(name);
}

/**
 * 舱门/货舱门通道：FSLTL 只有 4 族带可动门——crj7 的 EXIT_OPEN（翼上出口）、
 * e290 的 Cargo_Door_Front/Rear、sf34 的 cargo_door_anim、su95 的 door_*
 * （含前/后客舱门与前后货舱门）。起落架舱门（gear_door）必须排除，否则会
 * 跟客舱门一起开合。sf34 的 Cargo / Interior_CargoBay 是静态占位，无位移。
 */
function isDoorChannel(name) {
  if (typeof name !== 'string' || /gear/i.test(name)) return false;
  return /door|hatch|exit/i.test(name);
}

/**
 * 机翼弯曲（wing flex）：全 41 族只有 crjx 带 WING_FLEX_left/right 两条通道，
 * 行程很小（约 0.02，机翼上下 1° 左右）。0 = 地面下垂，1 = 空中上拱。
 */
function isWingFlexChannel(name) {
  return (
    typeof name === 'string' && /wing[\s_-]?flex|wing[\s_-]?bend/i.test(name)
  );
}

const SIMVAR_SELECTORS = {
  // 起落架按语义全收：FSLTL 各源命名不统一（c_gear/main_gear_c/nose_gear/
  // GEAR_left/GEAR_ANIMATION_POSITION…），旧的四条正则只覆盖 Asobo 命名，
  // 导致 25 个族（e170/e190/sf34/b744/b78x/md11f…）起落架从未被驱动。
  // steer 是前轮转向（steer 输入驱动），不能跟着 gear 0..1 走，排除。
  gear: (name) =>
    typeof name === 'string' && /gear/i.test(name) && !/steer/i.test(name),
  // 谓词而非正则数组：见 isFlapChannel 的说明。
  flaps: isFlapChannel,
  slats: isSlatChannel,
  doors: isDoorChannel,
  wingFlex: isWingFlexChannel,
  onGround: [/SIM_ON_GROUND/i],
  altAgl: [/PLANE_ALT_ABOVE_GROUND/i],
  yawRate: [/ROTATION_VELOCITY_BODY_Y/i],
};

// 前轮转向：各族命名在 GEAR_STEER / GEAR_CENTER_STEER_ANGLE / front_gear_steer /
// nose_steering / center_gear_steer / WHEEL_RPM（at45/at46 实为转向）之间变化，
// 轨道都是 0..tmax 对左满舵..右满舵、中点中立。ROTATION_VELOCITY_BODY_Y 是
// 机身偏航角速度（b788/b789/a359），同属转向语义。
const STEER_SELECTORS = [
  /GEAR_(CENTER_)?STEER/i,
  /GEAR_CENTER_STEER_ANGLE/i,
  /front_gear_steer/i,
  /nose_steering/i,
  /center_gear_steer/i,
  /WHEEL_RPM/i,
  /ROTATION_VELOCITY_BODY_Y/i,
];

function isSteerChannel(name) {
  return (
    typeof name === 'string' && STEER_SELECTORS.some((re) => re.test(name))
  );
}

// 转向通道族级黑名单（视觉复测实测，见 D:\System\文档\Doubao\FSLTL-steer-视觉复测.md）：
// 只列“有转向通道但绑错”的族；没有通道的族（e190/e75l/dh8c 等）本来就不会进
// steerShapes，写进来只是噪音。
// - e170：轨道绑到 7–11 m 立方体占位节点，右舵时整块绕过机身轴横扫机身
//   （4 机位像素变化 3092/29473，两侧严重不对称）；
// - bcs1：前起落架只剩两片断裂方块，转向时碎片摆动。
// 另一类：GEAR_STEER 通道装的是起落架收放（全轨道 180°），驱动后整组收放而非
// 前轮偏转——a306 绑 node57/58/60_GEAR_ANIMATION_POSITION（转向段内 yaw 恒 0）、
// at75/at76 绑 node15_..._GEAR_ANIMATION_POSITION_0_06（180° 收放）。
const STEER_FAMILY_BLOCKLIST = new Set([
  'e170',
  'bcs1',
  'a306',
  'at75',
  'at76',
]);

// 源轨道绑错了节点、但资产里有官方转向空节点可用的族：改绑到官方节点，
// 并把轨道里的绝对四元数换算成相对目标 rest 的增量（否则会被目标 rest 的
// 180° 差异翻转，e290 的 c_gear_Steering rest 是 [1,0,0,0]，源 NoseGear.008
// 是 [0,0.707,0,0.707]）。官方节点是转向柱，绕它转才是前轮偏转而不是轮轴自转。
const STEER_NODE_OVERRIDE = new Map([['e290', 'c_gear_Steering']]);

// 风扇通道绑到空节点、但资产里有独立风扇盘网格的族：改绑到真实网格。
// e290 的 ENG_SPIN_SLOW_left/right 分别指向 engine0_Fan / engine01_Fan（无 mesh），
// 而同族有 FanBlades_L / FanBlades_R（0.16×1.98×1.98 的盘，三轴里 X 最薄）。
// 其余 9 个缺 N1 的喷气族没有可分风扇盘（只找到轮组网格），属资产未烘，代码补不了。
const FAN_NODE_OVERRIDE = new Map([
  [
    'e290',
    new Map([
      ['engine0_Fan', 'FanBlades_L'],
      ['engine01_Fan', 'FanBlades_R'],
    ]),
  ],
]);

/**
 * 转向轨道形状。FSLTL 实测两派：
 * - span：0..tmax 单调，t=0 左满舵、t=tmax 右满舵（a306 178°、b744 89°、md11f 127°）；
 * - loop：0..tmax 是整圈 360°，两端姿态相同、中点是满舵（a320/b734/b738/b78x/crjx/
 *   dh8c/e170/e190/e290/e75l/sf34）。按 span 映射会让 steer=0 时前轮打满 180°。
 * 判据：端到端转角 <30° 且中点转角 >120° 即 loop。
 */
function steerTrackShape(a) {
  let rot = null;
  for (const nd of a.nodes) {
    if (
      nd.tracks &&
      nd.tracks.rotation &&
      nd.tracks.rotation.keys &&
      nd.tracks.rotation.keys.length > 1
    ) {
      rot = nd.tracks.rotation;
      break;
    }
  }
  if (!rot) return { mode: 'span', t0: 0, t1: a.tmax || 1 };
  const ks = rot.keys;
  const t0 = ks[0][0];
  const t1 = ks[ks.length - 1][0];
  const q0 = ks[0];
  const angTo = (q) => {
    const d = Math.abs(
      q0[1] * q[1] + q0[2] * q[2] + q0[3] * q[3] + q0[4] * q[4],
    );
    return (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
  };
  const tm = t0 + (t1 - t0) * 0.5;
  let qMid = ks[0];
  let bd = Infinity;
  for (const k of ks) {
    const dd = Math.abs(k[0] - tm);
    if (dd < bd) {
      bd = dd;
      qMid = k;
    }
  }
  const endDeg = angTo(ks[ks.length - 1]);
  const midDeg = angTo(qMid);
  const mode = endDeg < 30 && midDeg > 120 ? 'loop' : 'span';
  const span = t1 - t0 || 1;
  // 与运行时 applyNode 走同一条 slerp 采样路径，避免"最近关键帧"估算与实际插值不符
  const qAt = (f) => {
    const ff =
      mode === 'loop' ? ((f % 1) + 1) % 1 : Math.max(0, Math.min(1, f));
    return sampleTrack(rot, t0 + ff * span, true, new Quaternion());
  };
  const angBetween = (qa, qb) => {
    const d = Math.abs(qa.x * qb.x + qa.y * qb.y + qa.z * qb.z + qa.w * qb.w);
    return (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
  };
  // 中立点：轨道上与 GLB 静止姿态最接近的位置（各族 rest 不一定落在 t0 或中点，
  // a320 实测 rest 与 t0 差约 45°，直接用 0.5 当基准 steer=0 时前轮会歪着）。
  let neutral = 0.5;
  let restGapDeg = 180;
  const restQ = a.nodes[0] && a.nodes[0].rest && a.nodes[0].rest.r;
  if (restQ) {
    const rq = Quaternion.unpack(restQ, 0, new Quaternion());
    let bestAng = 999;
    for (let i = 0; i <= 128; i++) {
      const f = i / 128;
      const ang = angBetween(rq, qAt(f));
      if (ang < bestAng) {
        bestAng = ang;
        neutral = f;
      }
    }
    restGapDeg = bestAng;
  }
  // 按累计转角找 ±45° 对应的归一偏移量：轨道并不匀速（a320 走到 0.125 已转 93°，
  // b734/b738 后半段又几乎不动），固定步长会一边打满一边不动。
  const qN = qAt(neutral);
  const MAX_STEER_DEG = 20;
  let posNorm = 0;
  let negNorm = 0;
  for (let i = 1; i <= 128; i++) {
    const d = i / 128;
    if (!posNorm && angBetween(qN, qAt(neutral + d)) >= MAX_STEER_DEG)
      posNorm = d;
    if (!negNorm && angBetween(qN, qAt(neutral - d)) >= MAX_STEER_DEG)
      negNorm = d;
    if (posNorm && negNorm) break;
  }
  if (!posNorm) posNorm = mode === 'loop' ? 0.5 : 1 - neutral;
  if (!negNorm) negNorm = mode === 'loop' ? 0.5 : neutral;
  // 三道门禁，任一命中就不接转向（宁可不转，不能把前轮拧成 90°以上）：
  // 1) GLB 静止姿态与轨道最近帧差 20° 以上——a320/b734/b738 的 GEAR_STEER 实际绑的是
  //    SIM_ON_GROUND 通道，rest 与轨道差约 45°，静止时前轮就是歪的；
  // 2) 左右满舵行程不对称（|posNorm-negNorm|>0.12）——e290 的 NoseGear.008、
  //    sf34 的 fsusp、b744 多节点轨道实测一边 135°一边 45°；
  // 3) 单侧行程超过轨道一半，说明轨道形状与转向语义不符。
  return {
    mode,
    t0,
    t1: t1 > t0 ? t1 : t0 + 1,
    neutral: Math.max(0, Math.min(1, neutral)),
    posNorm,
    negNorm,
    restGapDeg: Number(restGapDeg.toFixed(1)),
    disabled:
      restGapDeg > 20 ||
      Math.abs(posNorm - negNorm) > 0.12 ||
      posNorm > 0.5 ||
      negNorm > 0.5,
  };
}

const SPINNER_SELECTORS = [
  // 轮组滚动：FSLTL 各族命名在 WHEEL_ROLL / WHEEL_ROTATION_ANGLE / tire_anim /
  // tire_roll / tire_still_key / c_wheel 之间变化，但轨道都是单轴 180° 全幅，
  // 可循环采样。contactPoint 是空节点、WHEEL_RPM 是前轮转向（轴近竖直），排除。
  { re: /WHEEL_(ROLL|ROTATION_ANGLE)/i, kind: 'tire' },
  { re: /_tire_(anim|roll|blurred_key|still_key)/i, kind: 'tire' },
  { re: /(^|_)c_wheel$/i, kind: 'tire' },
  // 风扇 / 螺旋桨：blur 为快转，slow/still 为慢车变体（同为 180° 单轴），
  // 仅在没有 blur 通道的族兜底（bcs1/e290/e75l/e170/e190 实测只有 slow/still）。
  { re: /ENG_N1_RPM/i, kind: 'fan' },
  { re: /ENG_SPIN/i, kind: 'fan' },
  { re: /eng_fan_blades/i, kind: 'fan' },
  { re: /(^|_| )fan( blades)?( _| |$|_)(left|right|0|1|2)?$/i, kind: 'fan' },
  { re: /engine\d*_?fan/i, kind: 'fan' },
  { re: /N1_/i, kind: 'fan' },
  { re: /PROP_ROTATION_ANGLE/i, kind: 'prop' },
  { re: /prop[_\d]*(blur|blurred|spin|rotor|slow|still)/i, kind: 'prop' },
  { re: /PROP_(BLURRED|SPIN|CENTER)/i, kind: 'prop' },
  { re: /(^|_)prop_(left|right|center)(_|$)/i, kind: 'prop' },
];

// 轮组的空节点/转向/舱门/支柱不能按滚动轨道转，否则会甩出去或撕裂。
const TIRE_EXCLUDE =
  /contactpoint|wheel_rpm|steer|door|strut|shock|gear_leg|suspension/i;

// 扰流板 / 反推：都是 0..tmax 的单调短行程（实测各族 rot0=0°→rot1=30..64°、
// 反推平移 0→0.4..0.5 m），t=0 就是收上姿态，可以直接用 0..1 归一驱动。
// 与轮/桨不同，它们没有周期相位，只需要状态量（接地+减速时展开）。
const SPOILER_SELECTORS = [
  /SPOILER/i,
  /SPEED[\s_-]?BRAKE/i,
  /AIR[\s_-]?BRAKE/i,
];
const REVERSER_SELECTORS = [
  /REVERSER/i,
  /REVERSE[\s_-]?THRUST/i,
  /THRUST[\s_-]?REVERS/i,
];

function isSpoilerChannel(name) {
  return (
    typeof name === 'string' && SPOILER_SELECTORS.some((re) => re.test(name))
  );
}

function isReverserChannel(name) {
  return (
    typeof name === 'string' && REVERSER_SELECTORS.some((re) => re.test(name))
  );
}

// e170/e190 的 spoilers 轨道起点比静止姿态偏 45–57°，驱动 0 会常驻翘起——整族不接。
// 运行时另有 trackStartDeltaDeg>10° 的逐节点门禁，这里提前跳过省绑定。
const SPOILER_FAMILY_BLOCKLIST = new Set(['e170', 'e190']);

function classifySpinner(animName, nodeName) {
  const node = nodeName || '';
  const hay = animName + ' ' + node;
  if (TIRE_EXCLUDE.test(hay)) return null;
  for (const s of SPINNER_SELECTORS) {
    if (s.re.test(animName) || s.re.test(node)) return s.kind;
  }
  return null;
}

/** 轨道绕哪根轴转（取转角最大的一帧，返回单位轴向量）。 */
function rotationAxisOf(nd) {
  const rot = nd.tracks && nd.tracks.rotation;
  const keys = rot && rot.keys;
  if (!keys || keys.length < 2) return null;
  const k0 = keys[0];
  let best = null;
  let bestAng = -1;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const dot = Math.abs(
      k0[1] * k[1] + k0[2] * k[2] + k0[3] * k[3] + k0[4] * k[4],
    );
    const ang = 2 * Math.acos(Math.min(1, dot));
    if (ang > bestAng) {
      bestAng = ang;
      best = k;
    }
  }
  if (!best || bestAng < 0.03) return null;
  // dq = q1 * q0^-1（q0^-1 = [-x,-y,-z,w]）
  const q0x = k0[1],
    q0y = k0[2],
    q0z = k0[3],
    q0w = k0[4];
  const bx = best[1],
    by = best[2],
    bz = best[3],
    bw = best[4];
  const x = bw * -q0x + bx * q0w + by * -q0z - bz * -q0y;
  const y = bw * -q0y - bx * -q0z + by * q0w + bz * -q0x;
  const z = bw * -q0z + bx * -q0y - by * -q0x + bz * q0w;
  const s = Math.hypot(x, y, z);
  if (s < 1e-6) return null;
  return [x / s, y / s, z / s];
}

/** 一条 rotation 轨道相对首帧的最大转角（度）。 */
function maxTrackRotationDeg(tracks) {
  const rot = tracks && tracks.rotation;
  if (!rot || !rot.keys || rot.keys.length < 2) return 0;
  const k0 = rot.keys[0];
  let max = 0;
  for (const k of rot.keys) {
    const dot = Math.abs(
      k0[1] * k[1] + k0[2] * k[2] + k0[3] * k[3] + k0[4] * k[4],
    );
    const deg = (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI;
    if (deg > max) max = deg;
  }
  return max;
}

/**
 * FLAPS 是否可安全走 retarget。
 *
 * gltfpack 重打包会把整组襟翼动画后移一个变体号（源 _11 -> 成品 _12），
 * 按后缀匹配会整条丢或错配，所以襟翼需要 retarget。但源里混有作动筒/
 * 摇臂（单节点旋转 > 90°，B789 实测 node31/32 为 132.6°），按编号顺序
 * 配对会把它们落到真实翼面上，表现为整块翻面。
 *
 * 闸门只判“这条基名该不该走 retarget”：源/成品同基名的变体组（按变体号排序）
 * 节点数必须逐位相等。作动筒与静止朝向由 createPoseDriver 的逐节点过滤负责，
 * 与本判定无关。
 *
 * B789 `_11` 就是被这条挡住的：源 36 / 成品 35，逐位不等整条走 exact，
 * 不是“剔掉作动筒就能过”——剔完是 34，离 35 更远。
 */
function planFlapRetargetBases(model, poseMap) {
  const ok = new Set();
  const runtimeNodeNames = listModelNodeNames(model);
  if (!runtimeNodeNames.length) return ok;

  const prodByBase = new Map();
  for (const name of runtimeNodeNames) {
    const p = parseAnimNodeName(name);
    if (!prodByBase.has(p.base)) prodByBase.set(p.base, new Map());
    const m = prodByBase.get(p.base);
    m.set(p.variant, (m.get(p.variant) || 0) + 1);
  }

  const srcByBase = new Map();
  for (const def of Object.values(poseMap.anims || {})) {
    for (const [nodeName] of Object.entries(def.nodes || {})) {
      const p = parseAnimNodeName(nodeName);
      if (!srcByBase.has(p.base)) srcByBase.set(p.base, new Map());
      const m = srcByBase.get(p.base);
      m.set(p.variant, (m.get(p.variant) || 0) + 1);
    }
  }

  for (const [base, srcVariants] of srcByBase) {
    if (!isFlapChannel(base)) continue;
    const prodVariants = prodByBase.get(base);
    if (!prodVariants) continue;
    const s = [...srcVariants.keys()].sort(variantSort);
    const p = [...prodVariants.keys()].sort(variantSort);
    if (s.length !== p.length) continue;
    let same = true;
    for (let i = 0; i < s.length; i += 1) {
      if (srcVariants.get(s[i]) !== prodVariants.get(p[i])) {
        same = false;
        break;
      }
    }
    if (same) ok.add(base);
  }
  return ok;
}

/** 成品节点静止朝向与该源节点 rest 的夹角（度）。 */
function matrixVsQuatDeg(matrix, quat) {
  if (!matrix || !quat) return 0;
  // 注意：Cesium 的 Matrix4.getRotation(matrix, result) 写入的是 Matrix3，
  // 直接传 Quaternion 会得到一个空四元数（实测 0,0,0,0），dot 恒为 0、
  // 夹角恒为 180°，结果每一块襟翼都会被判成"朝向不符"而丢弃。
  const q = Quaternion.fromRotationMatrix(
    Matrix4.getRotation(matrix, new Matrix3()),
  );
  const dot = Math.abs(
    q.x * quat[0] + q.y * quat[1] + q.z * quat[2] + q.w * quat[3],
  );
  return (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI;
}

export {
  clamp01,
  sampleTrack,
  parseAnimNodeName,
  buildRetargetMap,
  resolveNode,
  isFlapChannel,
  isSlatChannel,
  STEER_FAMILY_BLOCKLIST,
  STEER_NODE_OVERRIDE,
  FAN_NODE_OVERRIDE,
  steerTrackShape,
  isSteerChannel,
  SIMVAR_SELECTORS,
  STEER_SELECTORS,
  SPOILER_SELECTORS,
  isSpoilerChannel,
  isReverserChannel,
  SPOILER_FAMILY_BLOCKLIST,
  classifySpinner,
  rotationAxisOf,
  maxTrackRotationDeg,
  planFlapRetargetBases,
  matrixVsQuatDeg,
};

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
import {
  Matrix3,
  Matrix4,
  Quaternion,
  Cartesian3,
  TranslationRotationScale,
} from 'cesium';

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
  const runtimeNodes = model.sceneGraph && model.sceneGraph._runtimeNodes;
  if (!Array.isArray(runtimeNodes)) return new Map();

  const prodByBase = new Map();
  for (const runtimeNode of runtimeNodes) {
    const name = runtimeNode && runtimeNode._name;
    if (typeof name !== 'string') continue;
    const p = parseAnimNodeName(name);
    if (!prodByBase.has(p.base)) prodByBase.set(p.base, new Map());
    addToGroup(prodByBase.get(p.base), p.variant, { name, num: p.num });
  }

  const sourceByBase = new Map();
  for (const def of Object.values(poseMap.anims || {})) {
    for (const nodeName of Object.keys(def.nodes || {})) {
      const p = parseAnimNodeName(nodeName);
      if (!sourceByBase.has(p.base)) sourceByBase.set(p.base, new Map());
      addToGroup(sourceByBase.get(p.base), p.variant, { nodeName, num: p.num });
    }
  }

  const map = new Map();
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
      for (let j = 0; j < count; j += 1)
        map.set(sourceNodes[j].nodeName, prodNodes[j].name);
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
  const runtimeNodes = model.sceneGraph && model.sceneGraph._runtimeNodes;
  if (!Array.isArray(runtimeNodes)) return undefined;

  const candidates = [];
  const suffix = `_anim_${semantic}`;
  for (const runtimeNode of runtimeNodes) {
    const name = runtimeNode && runtimeNode._name;
    if (
      typeof name === 'string' &&
      (name === nodeName || name.endsWith(suffix) || name.endsWith(semantic))
    ) {
      candidates.push(name);
    }
  }

  if (semantic.includes('GEAR_ANIMATION_POSITION')) {
    const base = semantic.replace(/_\d+$/, '');
    if (base !== semantic) {
      const re = new RegExp(
        `_anim_${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d+$`,
      );
      for (const runtimeNode of runtimeNodes) {
        const name = runtimeNode && runtimeNode._name;
        if (typeof name === 'string' && re.test(name)) candidates.push(name);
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

// e170 的 spoilers 轨道起点就比静止姿态偏 45–57°，驱动 0 会常驻翘起——整族不接。
const SPOILER_FAMILY_BLOCKLIST = new Set(['e170']);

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
  const runtimeNodes = model.sceneGraph && model.sceneGraph._runtimeNodes;
  if (!Array.isArray(runtimeNodes)) return ok;

  const prodByBase = new Map();
  for (const runtimeNode of runtimeNodes) {
    const name = runtimeNode && runtimeNode._name;
    if (typeof name !== 'string') continue;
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
  // 其中不是同名命中、而是靠后缀模糊匹配绑上的（同一后缀可能有几十个候选，
  // 等于按顺序猜）。b744 的 FLAPS_left 有 4 个走这条，验收要看这个数。
  let flapFuzzy = 0;
  // 轮/桨通道整条绑不上时的诊断（验收用）
  const poseDropped = [];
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
    const isFlapAnim = isFlapName(name);
    for (const [nodeName, nd] of Object.entries(def.nodes)) {
      if (isFlapAnim) {
        const rot = maxTrackRotationDeg(nd.tracks);
        if (rot > 90) {
          flapDropped.push({
            anim: name,
            node: nodeName,
            deg: Number(rot.toFixed(1)),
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
        if (isFlapAnim)
          flapDropped.push({ anim: name, node: nodeName, reason: 'noNode' });
        continue;
      }
      if (isFlapAnim) {
        // 静止朝向校验：applyNode 写的是源节点绝对 TRS，成品 rest 与源 rest
        // 差得多时（A332 实测 6 对约 90°），一拖襟翼整块会被拽到源朝向，
        // 表现为常驻错位而不是动画。超过 10° 判为不可用，宁可不转。
        const delta = matrixVsQuatDeg(node.matrix, nd.rest && nd.rest.r);
        if (delta > 10) {
          flapDropped.push({
            anim: name,
            node: nodeName,
            deg: Number(delta.toFixed(1)),
            reason: 'rest',
          });
          continue;
        }
        flapBound += 1;
        if (fuzzy) flapFuzzy += 1;
        if (/flap/i.test(nodeName)) flapPartsBound += 1;
      }
      nodes.push({ node, rest: nd.rest, tracks: nd.tracks, srcName: nodeName });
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
          const tgtM = Matrix4.clone(tgt.matrix, new Matrix4());
          const tgtQ = Quaternion.fromRotationMatrix(
            Matrix4.getMatrix3(tgtM, new Matrix3()),
            new Quaternion(),
          );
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
            rest: {
              t: [tgtM[12], tgtM[13], tgtM[14]],
              r: [tgtQ.x, tgtQ.y, tgtQ.z, tgtQ.w],
              s: [1, 1, 1],
            },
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
          node: nd.srcName || nd.node?._name || nd.node?.name || '',
          matrix: Array.from(nd.node.matrix || []),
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
    applyGroup('onGround', onGround ? 1 : 0);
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
            node: nd.node._name,
            why: 'claimed',
          });
        continue;
      }
      const nodeName = nd.node._name || nd.node.name || '';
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
          const rn = nd.node._runtimeNode || nd.node;
          const m = rn._transformToRoot;
          const p = m ? Matrix4.getTranslation(m, new Cartesian3()) : null;
          return {
            name: nd.node._name || nd.node.name || '',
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
  const { skipFlaps = false, skipLiftDevices = false, family = '' } = options;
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
  const targets = new Map();
  const added = [];
  const targetFor = (name) => {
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
  return {
    setState,
    reset,
    update() {},
    get animNames() {
      return [...targets.keys()];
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

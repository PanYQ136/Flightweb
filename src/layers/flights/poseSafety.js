/**
 * 近景姿态通道的安全门禁（纯函数，可单测）。
 *
 * FSLTL 的 poses 来自 MSFS 源模型，部分“襟翼/缝翼”轨道实际绑到作动筒、
 * 摇臂或整组机翼：B788/B789 的 node31/32、50/51 相对首帧转 132.6°；
 * A306/B744 的 SLATS 通道里混入 107–124° 的节点。把这种节点当翼面驱动，
 * 会整块拉离机翼。这里按“行程上限 + 成品/源 rest 朝向差”双重门禁，
 * 只保留真正的升力面；宁可不摆，也不留破面。
 */

export const LIFT_TRAVEL_LIMITS = {
  flaps: 90,
  slats: 90,
};
export const LIFT_REST_DELTA_LIMITS = {
  flaps: 10,
  slats: 15,
};

export function liftKindOfChannel(name) {
  const n = String(name || '');
  if (/slat/i.test(n)) return 'slats';
  if (/flap/i.test(n)) return 'flaps';
  return null;
}

/**
 * @param {'flaps'|'slats'} kind
 * @param {number} travelDeg 相对首帧的最大旋转，度
 * @param {number} restDeltaDeg 成品 rest 与源 rest 的朝向差，度
 * @returns {{ safe: boolean, reason: string|null }}
 */
export function liftNodeSafety(kind, travelDeg, restDeltaDeg = 0) {
  const travelLimit = LIFT_TRAVEL_LIMITS[kind];
  const restLimit = LIFT_REST_DELTA_LIMITS[kind];
  if (!Number.isFinite(travelDeg) || travelDeg < 0) {
    return { safe: false, reason: 'bad-travel' };
  }
  if (travelDeg > travelLimit) return { safe: false, reason: 'travel' };
  if (!Number.isFinite(restDeltaDeg)) {
    return { safe: false, reason: 'bad-rest' };
  }
  if (restDeltaDeg > restLimit) return { safe: false, reason: 'rest' };
  return { safe: true, reason: null };
}

/** 扰动/起落架模块的平移行程：相对首帧的最大 3D 位移（米）。 */
export function trackTranslationRangeM(tracks) {
  const tr = tracks && tracks.translation;
  if (!tr || !tr.keys || tr.keys.length < 2) return 0;
  const k0 = tr.keys[0];
  let max = 0;
  for (const k of tr.keys) {
    const dx = (Number(k[1]) || 0) - (Number(k0[1]) || 0);
    const dy = (Number(k[2]) || 0) - (Number(k0[2]) || 0);
    const dz = (Number(k[3]) || 0) - (Number(k0[3]) || 0);
    max = Math.max(max, Math.hypot(dx, dy, dz));
  }
  return max;
}

/** 扰流板/减速板的物理上限。真实全展约 55–70°；90° 已经接近竖直，
 *  超过就不是扰流板；平移 0.55 m 足够覆盖作动筒行程，再大说明绑到了舱门/
 *  翼梁等别的构件。 */
export const SPOILER_MAX_SAFE_DEG = 90;
export const SPOILER_MAX_SAFE_TRANSLATE_M = 0.55;

/** 轨道第一帧与 rest 朝向的夹角。FSLTL 部分通道的 t=0 不是静止姿态：
 *  e170/e190 的 spoilers 起点高 45–57°，直接驱动 0 会让减速板常驻翘起。 */
export function trackStartDeltaDeg(tracks, restQuat) {
  const k = tracks && tracks.rotation && tracks.rotation.keys?.[0];
  if (!k || !Array.isArray(restQuat) || restQuat.length < 4) return null;
  const dot = Math.min(
    1,
    Math.abs(
      k[1] * restQuat[0] +
        k[2] * restQuat[1] +
        k[3] * restQuat[2] +
        k[4] * restQuat[3],
    ),
  );
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

/** 扰流板/减速板：真实全展约 60°，超过 90° 或平移 >0.55 m 判为绑错件。 */
export function spoilerNodeSafety(travelDeg, translateM = 0) {
  if (!Number.isFinite(travelDeg) || travelDeg > SPOILER_MAX_SAFE_DEG) {
    return { safe: false, reason: 'travel' };
  }
  if (
    !Number.isFinite(translateM) ||
    translateM > SPOILER_MAX_SAFE_TRANSLATE_M
  ) {
    return { safe: false, reason: 'translate' };
  }
  return { safe: true, reason: null };
}

/** 起落架：允许翻转 240°，但平移超过 4 m 或 rest 差 >20° 判为绑错件。 */
export function gearNodeSafety(travelDeg, translateM = 0, restDeltaDeg = 0) {
  if (!Number.isFinite(travelDeg) || travelDeg > 240) {
    return { safe: false, reason: 'travel' };
  }
  if (!Number.isFinite(translateM) || translateM > 4) {
    return { safe: false, reason: 'translate' };
  }
  if (!Number.isFinite(restDeltaDeg) || restDeltaDeg > 20) {
    return { safe: false, reason: 'rest' };
  }
  return { safe: true, reason: null };
}

/**
 * 起落架旋转轴。真起落架绕横向轴（glTF Y-up 的 ±X）收放；若轨道实际绕
 * 垂直轴（Y）转，腿会像雨刷一样横扫机身，就是“起落架偏转”的破面来源。
 * 舱门不套这条：舱门本来就可以绕任意轴开合。
 *
 * 四元数在此手算，避免纯函数模块依赖 Cesium。
 *
 * @param {number[]|null} axis 单位轴 [x,y,z]
 * @param {number} travelDeg 相对首帧最大旋转，度
 * @param {boolean} isDoor 通道是否为舱门
 * @returns {{safe:boolean, reason:string|null}}
 */
export function gearAxisSafety(axis, travelDeg, isDoor = false) {
  if (isDoor) return { safe: true, reason: null };
  if (!Number.isFinite(travelDeg) || travelDeg < 15)
    return { safe: true, reason: null };
  if (!Array.isArray(axis) || axis.length < 3)
    return { safe: false, reason: 'axis-unknown' };
  const [x, y, z] = axis.map(Number);
  if (![x, y, z].every(Number.isFinite))
    return { safe: false, reason: 'axis-unknown' };
  // 绕垂直轴为主（|y| > 0.7 且横向分量 < 0.35）→ 横扫，不是收放。
  const lateral = Math.hypot(x, z);
  if (Math.abs(y) > 0.7 && lateral < 0.35)
    return { safe: false, reason: 'axis-yaw' };
  // 绕前后轴（Z）为主 → 腿像螺旋桨一样绕机身滚，也不是收放。
  if (Math.abs(z) > 0.8 && Math.abs(x) < 0.35)
    return { safe: false, reason: 'axis-roll' };
  return { safe: true, reason: null };
}

/**
 * 从一条旋转轨道取“首帧 → 最远帧”的相对转轴。最远帧按四元数夹角选，
 * 不假设最后一条关键帧就是终点（收放轨道可能回到 rest）。
 *
 * @param {{keys:Array[]}|null} tracks
 * @returns {number[]|null} 单位轴 [x,y,z]，无法判定时为 null
 */
export function trackRotationAxis(tracks) {
  const rk = tracks && tracks.rotation && tracks.rotation.keys;
  if (!Array.isArray(rk) || rk.length < 2) return null;
  const q0 = { x: rk[0][1], y: rk[0][2], z: rk[0][3], w: rk[0][4] };
  let best = null;
  let bestAngle = 0;
  for (let i = 1; i < rk.length; i += 1) {
    const q = { x: rk[i][1], y: rk[i][2], z: rk[i][3], w: rk[i][4] };
    const dot = Math.min(
      1,
      Math.abs(q0.x * q.x + q0.y * q.y + q0.z * q.z + q0.w * q.w),
    );
    const angle = 2 * Math.acos(dot);
    if (angle > bestAngle) {
      bestAngle = angle;
      best = q;
    }
  }
  if (!best || bestAngle < 1e-4) return null;
  // d = q × q0⁻¹；单位轴 = d 的向量部分 / sin(θ/2)。
  const inv = { x: -q0.x, y: -q0.y, z: -q0.z, w: q0.w };
  const d = {
    x: best.w * inv.x + best.x * inv.w + best.y * inv.z - best.z * inv.y,
    y: best.w * inv.y - best.x * inv.z + best.y * inv.w + best.z * inv.x,
    z: best.w * inv.z + best.x * inv.y - best.y * inv.x + best.z * inv.w,
    w: best.w * inv.w - best.x * inv.x - best.y * inv.y - best.z * inv.z,
  };
  const sinHalf = Math.hypot(d.x, d.y, d.z);
  if (!Number.isFinite(sinHalf) || sinHalf < 1e-6) return null;
  // 夹角超过 180° 时 sin(θ/2) 仍为正；用绝对值保证轴方向稳定。
  return [
    Math.abs(d.x) / sinHalf,
    Math.abs(d.y) / sinHalf,
    Math.abs(d.z) / sinHalf,
  ];
}

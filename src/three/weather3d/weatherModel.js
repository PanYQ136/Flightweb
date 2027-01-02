/**
 * 台风 / 云顶 / 风切变 3D —— 纯函数层（不依赖 three / Cesium）。
 *
 * 数据诚实边界：当前 /api/typhoon 归一后只有 name/lat/lon/category，GFS 只有
 * 10 m 风、Open-Meteo 只有地面变量，没有真实三维结构/多层风切变。因此本模块
 * 全部是显式 DEMO 参数化模型，只用于演示形态与公式，不代表官方预报。
 */

export const KT_TO_MS = 0.514444;
export const SHEAR_KT_PER_1000FT_PER_S1 = 592.5; // 1 s⁻¹ = 592.5 kt/1000ft
export const SHEAR_KT_PER_1000FT_PER_MPS_KM = 0.5925;
export const EYE_RADIUS_RATIO = 0.35;
export const DEFAULT_SURFACE_TEMP_C = 28;
export const CLOUD_LAPSE_RATE = 6.5; // K/km
export const MAX_CLOUD_TOP_KM = 16;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** 确定性伪随机数（供云团采样与单测复现）。 */
export function makeRng(seed = 20270102) {
  let a = seed >>> 0 || 1;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function defaultHollandParams() {
  return {
    pcHpa: 955,
    pnHpa: 1010,
    rmaxKm: 38,
    B: 1.4,
    vmaxMs: 50,
    rho: 1.15,
  };
}

/** Holland 气压剖面（hPa）：r=0 → 中心气压，r→∞ → 环境气压。 */
export function hollandPressureHpa(rKm, params = defaultHollandParams()) {
  const p = { ...defaultHollandParams(), ...params };
  const r = Number(rKm);
  if (!finite(r) || r <= 0) return p.pcHpa;
  const x = Math.pow(p.rmaxKm / r, p.B);
  return p.pcHpa + (p.pnHpa - p.pcHpa) * Math.exp(-x);
}

/** Holland 梯度风（m/s），在 r=rmax 处最大。 */
export function hollandGradientWindMs(rKm, params = defaultHollandParams()) {
  const p = { ...defaultHollandParams(), ...params };
  const r = Number(rKm);
  if (!finite(r) || r <= 0 || !(p.rmaxKm > 0) || !(p.rho > 0)) return 0;
  const x = Math.pow(p.rmaxKm / r, p.B);
  const dpPa = Math.max(0, (p.pnHpa - p.pcHpa) * 100);
  const value = (p.B / p.rho) * x * dpPa * Math.exp(-x);
  return value > 0 ? Math.sqrt(value) : 0;
}

/** 归一化形状 f(r)=Vg(r)/Vg(rmax)，f(rmax)=1 精确成立（≤1e-12）。 */
export function normalizedWindShape(rKm, params = defaultHollandParams()) {
  const p = { ...defaultHollandParams(), ...params };
  const atMax = hollandGradientWindMs(p.rmaxKm, p);
  if (!(atMax > 0)) return 0;
  return hollandGradientWindMs(rKm, p) / atMax;
}

/** 涡旋眼区半径（km）：取 Rmax 的固定比例，供 DEMO 形态显示。 */
export function eyeRadiusKm(rmaxKm) {
  return Math.max(0, (finite(rmaxKm) ? rmaxKm : 38) * EYE_RADIUS_RATIO);
}

/**
 * 指定半径/方位角处的风矢量（m/s）。
 * 方位角 α 从正北顺时针：北 0°、东 90°、南 180°、西 270°。
 * 北半球逆时针：east = −V·cosα, north = +V·sinα；
 * 南半球顺时针：east = +V·cosα, north = −V·sinα。
 */
export function windVectorAt(
  rKm,
  azimuthRad,
  params = defaultHollandParams(),
  hemisphere = 'N',
) {
  const p = { ...defaultHollandParams(), ...params };
  const shape = normalizedWindShape(rKm, p);
  const speed = Math.max(0, p.vmaxMs) * shape;
  const a = finite(azimuthRad) ? azimuthRad : 0;
  const sign = hemisphere === 'S' ? 1 : -1;
  return {
    rKm,
    azimuthRad: a,
    speed,
    east: sign * speed * Math.cos(a),
    north: -sign * speed * Math.sin(a),
    hemisphere: hemisphere === 'S' ? 'S' : 'N',
  };
}

/** 红外亮温 → 云顶高度（km）的粗略示意映射（必须标注「示意」）。 */
export function cloudTopHeightKm(tbC, sfcT = DEFAULT_SURFACE_TEMP_C) {
  if (!finite(Number(tbC))) return 0;
  const surface = finite(Number(sfcT)) ? Number(sfcT) : DEFAULT_SURFACE_TEMP_C;
  return clamp((surface - Number(tbC)) / CLOUD_LAPSE_RATE, 0, MAX_CLOUD_TOP_KM);
}

/**
 * 生成 DEMO 云团采样（确定性）：眼墙 + 对数螺旋雨带，高度由亮温映射。
 * @returns {{azimuthRad:number, rKm:number, heightKm:number, tbC:number, scale:number, eyeWall:boolean}[]}
 */
export function demoCloudPuffs(count = 520, params = defaultHollandParams()) {
  const p = { ...defaultHollandParams(), ...params };
  const rng = makeRng(20270102);
  const eyeR = Math.max(1, eyeRadiusKm(p.rmaxKm));
  const total = Math.max(0, Math.min(3000, Math.floor(count)));
  const puffs = [];
  for (let i = 0; i < total; i += 1) {
    let azimuth = rng() * Math.PI * 2;
    let rKm;
    let heightBoost = 0;
    let eyeWall = false;
    const roll = rng();
    if (roll < 0.32) {
      // 眼墙：紧贴 eyeRadius 的强对流环。
      eyeWall = true;
      rKm = eyeR * (0.88 + rng() * 0.34);
      heightBoost = 3.2;
    } else {
      // 螺旋雨带：r = r0 · exp(k·θ)，用多条带 + 随机抖动形成层次。
      const band = Math.floor(rng() * 3);
      const base = eyeR * (1.25 + band * 0.55 + rng() * 2.9);
      const spiral = 0.12 * band;
      azimuth = (azimuth + spiral * Math.log(1 + base / eyeR)) % (Math.PI * 2);
      rKm = base + (rng() - 0.5) * p.rmaxKm * 0.55;
      rKm = Math.max(eyeR * 0.95, Math.min(p.rmaxKm * 5.2, rKm));
      heightBoost = 0.6 + rng() * 1.2;
    }
    const h = clamp(
      7.4 + heightBoost + (rng() - 0.5) * 2.4,
      2.5,
      MAX_CLOUD_TOP_KM,
    );
    const tbC = DEFAULT_SURFACE_TEMP_C - h * CLOUD_LAPSE_RATE;
    puffs.push({
      azimuthRad: azimuth,
      rKm,
      heightKm: h,
      tbC,
      scale: 0.55 + rng() * 0.85,
      eyeWall,
    });
  }
  return puffs;
}

/** 风切变换算：S(s⁻¹) → m/s/km 与 kt/1000ft。 */
export function shearConversions(shearPerSec) {
  const s = finite(Number(shearPerSec)) ? Math.abs(Number(shearPerSec)) : 0;
  return {
    perSec: s,
    mpsPerKm: s * 1000,
    ktPer1000ft: s * SHEAR_KT_PER_1000FT_PER_S1,
  };
}

/** 单层风切变矢量：Δu/Δz 与 Δv/Δz 的模。 */
export function windShear({ uLow, vLow, uHigh, vHigh, dzM }) {
  const dz = Number(dzM);
  if (
    ![uLow, vLow, uHigh, vHigh, dz].every((v) => finite(Number(v))) ||
    !(dz > 0)
  ) {
    return { shearPerSec: 0, mpsPerKm: 0, ktPer1000ft: 0, du: 0, dv: 0 };
  }
  const du = Number(uHigh) - Number(uLow);
  const dv = Number(vHigh) - Number(vLow);
  const mag = Math.hypot(du, dv) / dz;
  const conv = shearConversions(mag);
  return {
    du,
    dv,
    shearPerSec: conv.perSec,
    mpsPerKm: conv.mpsPerKm,
    ktPer1000ft: conv.ktPer1000ft,
  };
}

export function defaultShearLayers() {
  return [
    { id: 'low', label: '低层 1.5 km', altKm: 1.5, uMs: 4, vMs: 2 },
    { id: 'mid', label: '中层 6 km', altKm: 6, uMs: 12, vMs: 3 },
    { id: 'high', label: '高层 12 km', altKm: 12, uMs: 38, vMs: 10 },
  ];
}

/** 三层风切变剖面（相邻层 + 低→高整层），全部 DEMO。 */
export function computeShearProfile(layers = defaultShearLayers()) {
  const list =
    Array.isArray(layers) && layers.length ? layers : defaultShearLayers();
  const pairs = [];
  for (let i = 0; i < list.length - 1; i += 1) {
    const low = list[i];
    const high = list[i + 1];
    const shear = windShear({
      uLow: low.uMs,
      vLow: low.vMs,
      uHigh: high.uMs,
      vHigh: high.vMs,
      dzM: (high.altKm - low.altKm) * 1000,
    });
    pairs.push({
      from: low.id,
      to: high.id,
      label: `${low.altKm}–${high.altKm} km`,
      ...shear,
    });
  }
  const low = list[0];
  const high = list[list.length - 1];
  const deep = windShear({
    uLow: low.uMs,
    vLow: low.vMs,
    uHigh: high.uMs,
    vHigh: high.vMs,
    dzM: (high.altKm - low.altKm) * 1000,
  });
  return {
    layers: list.map((l) => ({ ...l })),
    pairs,
    deep: { label: `${low.altKm}–${high.altKm} km`, ...deep },
    demo: true,
  };
}

/** DEMO 风暴参数（明确 isDemo，面板必须显示 DEMO 徽标）。 */
export function demoStorm() {
  const params = defaultHollandParams();
  return {
    name: 'DEMO 台风 · 参数化涡旋',
    isDemo: true,
    hemisphere: 'N',
    lat: 24.5,
    lon: 128.0,
    category: 'DEMO',
    params,
    eyeRadiusKm: eyeRadiusKm(params.rmaxKm),
    maxWindGradientMs: hollandGradientWindMs(params.rmaxKm, params),
    note: '参数化形态演示，非官方预报；当前 /api/typhoon 不含三维结构字段',
  };
}

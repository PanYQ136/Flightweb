/**
 * 尾迹 / 气流粒子演示 —— 纯函数层（不依赖 three / Cesium）。
 *
 * 这是可视化演示模型：凝结尾迹使用「高度 ≥8000 m 且 T ≤ −40°C」的简化判据，
 * 翼尖涡使用 Lamb–Oseen 模型；不是完整 Schmidt–Appleman 判据，也不能用于
 * 尾流间隔计算。面板必须常驻 DEMO/示意标签。
 */

export const G0 = 9.80665;
export const T0 = 288.15;
export const LAPSE = 0.0065;
export const P0 = 101325;
export const R_AIR = 287.05;
export const EXP_P = 5.25588;
export const TROPOPAUSE_M = 11000;
export const T_STRAT = 216.65;
export const DEFAULT_ALTITUDE_M = 10000;
export const FPM_PER_MPS = 196.850394;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** 标准大气（0–11 km 对流层 + 11 km 以上等温层）：T(K), p(Pa), rho(kg/m³)。 */
export function atmosphereAt(altM = DEFAULT_ALTITUDE_M) {
  const h = finite(Number(altM)) ? Math.max(0, Number(altM)) : 0;
  let T;
  let p;
  if (h <= TROPOPAUSE_M) {
    T = T0 - LAPSE * h;
    p = P0 * Math.pow(T / T0, EXP_P);
  } else {
    T = T_STRAT;
    const p11 = P0 * Math.pow(T_STRAT / T0, EXP_P);
    p = p11 * Math.exp((-G0 * (h - TROPOPAUSE_M)) / (R_AIR * T));
  }
  return { altM: h, T, p, rho: p / (R_AIR * T) };
}

/** 凝结尾迹简化 DEMO 判据（高度 + 温度）。 */
export function contrailCriteria({ altM, tempC } = {}) {
  const alt = finite(Number(altM)) ? Number(altM) : 0;
  const temp = finite(Number(tempC))
    ? Number(tempC)
    : atmosphereAt(alt).T - 273.15;
  const altitudeOk = alt >= 8000;
  const tempOk = temp <= -40;
  return {
    ok: altitudeOk && tempOk,
    altitudeOk,
    tempOk,
    altM: alt,
    tempC: temp,
    demo: true,
    note: '简化演示判据，非完整 Schmidt–Appleman 模型',
  };
}

/** 环量 Γ = m·g / (ρ·V·b)（m²/s）。 */
export function circulationGamma({
  massKg = 65000,
  speedMs = 230,
  spanM = 35.8,
  rho,
  altM = DEFAULT_ALTITUDE_M,
} = {}) {
  const density = finite(Number(rho))
    ? Math.max(0.01, Number(rho))
    : atmosphereAt(altM).rho;
  const m = finite(Number(massKg)) ? Math.max(0, Number(massKg)) : 0;
  const v = finite(Number(speedMs)) ? Math.max(1, Number(speedMs)) : 1;
  const b = finite(Number(spanM)) ? Math.max(1, Number(spanM)) : 1;
  return (m * G0) / (density * v * b);
}

/** Lamb–Oseen 切向速度 vθ(r)（m/s）。 */
export function lambOseenVtheta(rM, rcM, gamma) {
  const r = Number(rM);
  const rc = Number(rcM);
  const g = Number(gamma);
  if (!(r > 0) || !(rc > 0) || !finite(g) || g <= 0) return 0;
  const ratio = r / rc;
  return (g / (2 * Math.PI * r)) * (1 - Math.exp(-ratio * ratio));
}

/** 两涡下沉速度 w_sink = Γ / (2π·b)（m/s）。 */
export function wakeSinkMs(gamma, spanM = 35.8) {
  const g = finite(Number(gamma)) ? Math.max(0, Number(gamma)) : 0;
  const b = finite(Number(spanM)) ? Math.max(1, Number(spanM)) : 1;
  return g / (2 * Math.PI * b);
}

/** 涡核半径随时间扩张 r_c(t) = sqrt(r_c0² + 4·ν_eff·t)。 */
export function vortexCoreRadiusM(rc0M, nuEff, tSec) {
  const rc0 = finite(Number(rc0M)) ? Math.max(0, Number(rc0M)) : 0;
  const nu = finite(Number(nuEff)) ? Math.max(0, Number(nuEff)) : 0;
  const t = finite(Number(tSec)) ? Math.max(0, Number(tSec)) : 0;
  return Math.sqrt(rc0 * rc0 + 4 * nu * t);
}

/** 尾迹宽度 w(t) = w0 + k_w·t（m）。 */
export function wakeWidthM(width0M, kw, tSec) {
  const w0 = finite(Number(width0M)) ? Math.max(0, Number(width0M)) : 0;
  const k = finite(Number(kw)) ? Math.max(0, Number(kw)) : 0;
  const t = finite(Number(tSec)) ? Math.max(0, Number(tSec)) : 0;
  return w0 + k * t;
}

/** 透明度随年龄衰减 α(a) = (1 − a/TTL)^1.5，超寿命为 0。 */
export function contrailAlpha(ageSec, ttlSec) {
  const ttl = Number(ttlSec);
  const age = Number(ageSec);
  if (!(ttl > 0) || !finite(age) || age >= ttl) return 0;
  const x = clamp(1 - Math.max(0, age) / ttl, 0, 1);
  return x ** 1.5;
}

export function nextPowerOfTwo(value) {
  let n = 1;
  const target = Math.max(1, Math.ceil(Number(value) || 1));
  while (n < target) n <<= 1;
  return n;
}

/** 粒子池容量 N ≥ rate·Tmax·sources，向上取 2 的幂。 */
export function particlePoolSize({
  emitRate = 160,
  maxLifeS = 12,
  sources = 1,
  minCapacity = 64,
} = {}) {
  const raw =
    Math.max(1, Number(emitRate) || 1) *
    Math.max(0.1, Number(maxLifeS) || 1) *
    Math.max(1, Number(sources) || 1);
  return nextPowerOfTwo(Math.max(minCapacity, Math.ceil(raw)));
}

/** 确定性伪随机数发生器（mulberry32），与天气云团同思路但独立导出。 */
export function createRng(seed = 20270102) {
  let a = seed >>> 0 || 1;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 稳态/启动期存活粒子期望数（固定寿命 TTL，匀速发射）。 */
export function expectedActiveCount({
  emitRate = 160,
  ttlS = 12,
  simTimeS = 0,
  capacity = 2048,
} = {}) {
  const total = emitRate * Math.min(Math.max(0, simTimeS), Math.max(0, ttlS));
  return Math.min(capacity, Math.floor(total + 1e-6));
}

/** DEMO 尾迹参数与派生量（面板与舞台共用）。 */
export function demoWakeParams() {
  const altitudeM = DEFAULT_ALTITUDE_M;
  const atm = atmosphereAt(altitudeM);
  const tempC = atm.T - 273.15;
  const massKg = 65000;
  const speedMs = 230;
  const spanM = 35.8;
  const rho = atm.rho;
  const gamma = circulationGamma({ massKg, speedMs, spanM, rho });
  const sink = wakeSinkMs(gamma, spanM);
  const emitRate = 160;
  const maxLifeS = 12;
  const sources = 2;
  const capacity = particlePoolSize({
    emitRate,
    maxLifeS,
    sources: 1,
  });
  const width0M = 1.2;
  const kw = 0.55;
  return {
    demo: true,
    altitudeM,
    tempC,
    massKg,
    speedMs,
    spanM,
    rho,
    gamma,
    sinkMs: sink,
    emitRate,
    maxLifeS,
    sources,
    capacity,
    rc0M: 2.2,
    nuEff: 1.5,
    width0M,
    kw,
    seed: 20270102,
    criteria: contrailCriteria({ altM: altitudeM, tempC }),
    widthAt5s: wakeWidthM(width0M, kw, 5),
    alphaAt2s: contrailAlpha(2, maxLifeS),
    expectedActive: {
      at2s: expectedActiveCount({
        emitRate,
        ttlS: maxLifeS,
        simTimeS: 2,
        capacity,
      }),
      at5s: expectedActiveCount({
        emitRate,
        ttlS: maxLifeS,
        simTimeS: 5,
        capacity,
      }),
      steady: expectedActiveCount({
        emitRate,
        ttlS: maxLifeS,
        simTimeS: maxLifeS,
        capacity,
      }),
    },
  };
}

export const GROUND_FLOOR_CLAMP_RADIUS_KM = 150;

export const GROUND_FLOOR_WARM_MAX_ALT_M = 4500;

/** Maximum feed fixes retained for dead reckoning. */
export const POSITION_HISTORY_LIMIT = 5;

export const LANDED_MISSING_POLL_LIMIT = 1;

export const MISSING_POLL_LIMIT = 3;

/** Cooldown in milliseconds after a transient source error. */
export const ERROR_BACKOFF_INTERVAL = 20000;

/**
 * #1：区域 bbox 快照只能证明「盒子里有什么」，不能证明盒子外的目标消失了。
 *
 * 服务端对相机视口请求返回 `OpenSky view bbox <span>deg`，全球快照返回
 * `worldwide upstream snapshot`。这里只认这一个前缀 —— 其它源的 coverage
 * 字符串（military / AIS / demo）一律保持原有严格语义，零行为变化。
 */
export const REGIONAL_COVERAGE_PREFIX = 'OpenSky view bbox ';

export function isRegionalCoverage(coverage) {
  return (
    typeof coverage === 'string' &&
    coverage.startsWith(REGIONAL_COVERAGE_PREFIX)
  );
}

/**
 * 「未证明消失」的保留窗（秒表级 300 s）。
 *
 * 两种情形共用同一个语义：① 部分接纳 / 无位置行不能证明目标消失；
 * ② 区域 bbox 快照不能证明盒外目标消失。原先前者是 records.js 里一个裸的
 * 300000 字面量，后者是我另定的数 —— 同一个含义不该有两个值。
 */
export const UNPROVEN_ABSENCE_RETAIN_MS = 300_000;

/**
 * 区域态下未覆盖目标按「年龄」而非「缺席轮数」淘汰。
 *
 * 原语义把 bbox 快照当 complete，于是按下跟随后相机从 12,000 km 俯冲到 10 km、
 * 数据源从全球切到区域，约 6,000 个框外目标在几轮内被判定"消失"并删除 ——
 * 实测航空器数 6062 → 58，也就是用户看到的"满屏飞机瞬间不见了"。
 *
 * 上限直接复用 UNPROVEN_ABSENCE_RETAIN_MS（300 s），与部分接纳的既有保留窗
 * 一致。已落地目标不享受延长保留，否则会退回"机场里停着幽灵飞机"的老问题。
 */
export const REGIONAL_RETAIN_MAX_MS = UNPROVEN_ABSENCE_RETAIN_MS;

/**
 * A：单轮删除上限。
 *
 * 同一轮轮询进来的目标 `observedReceiptMs` 完全相同，保留窗一到就整批同时
 * 过期。实机测到一轮之内 6957 → 157（同时删掉 6,800 个 billboard / 模型 /
 * 轨迹），观感就是"画面突然一空"。上限把大清扫摊到若干轮。
 *
 * 正常轮次的删除量只有几十个，远达不到这个阈值，因此它只在覆盖范围剧变
 * （全球快照 ↔ 视口 bbox）时才起作用。
 */
export const POLL_REMOVAL_CAP = 1000;

/** Local equirectangular distance used for viewer-proximate floor sampling. */
export { approxDistanceKm } from '../../geo/approxDistance.js';

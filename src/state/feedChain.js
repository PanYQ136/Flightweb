// @ts-check
/**
 * R1：数据源选择与降级链的单一事实来源（客户端与服务端共用）。
 * 手动可选四源：opensky / adsblol / adsbfi / demo。
 * 自动降级顺序固定 OpenSky → adsb.lol → adsb.fi（跳过已失败/已选者）。
 */
export const FEED_IDS = Object.freeze(['opensky', 'adsblol', 'adsbfi']);

/** 所选源失败后的降级顺序：固定链去掉所选源本身。 */
export function fallbackChain(requested) {
  const req = FEED_IDS.includes(requested) ? requested : 'opensky';
  return ['opensky', 'adsblol', 'adsbfi'].filter((id) => id !== req);
}

/** 上游自报名 → 源 id（状态栏/chip/降级标记共用）。 */
export function feedIdOfSourceName(name) {
  const s = String(name || '').toLowerCase();
  if (s.includes('adsb.fi')) return 'adsbfi';
  if (s.includes('adsb.lol')) return 'adsblol';
  if (s.includes('opensky')) return 'opensky';
  return null;
}

/** chip/菜单短名。 */
export function feedShortName(id) {
  return id === 'opensky'
    ? 'OpenSky'
    : id === 'adsblol'
      ? 'adsb.lol'
      : id === 'adsbfi'
        ? 'adsb.fi'
        : id === 'demo'
          ? 'DEMO'
          : String(id || '');
}

/** 实际生效源与所选源不一致即降级（demo 不参与比较）。 */
export function isDegraded(requested, actualSourceName) {
  if (!requested || requested === 'demo') return false;
  const actual = feedIdOfSourceName(actualSourceName);
  return actual != null && actual !== requested;
}

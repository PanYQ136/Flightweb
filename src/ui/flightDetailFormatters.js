/**
 * 详情卡的纯格式化函数（R-4）：只依赖入参与注入的 t，不读 DOM、不读全局。
 */

export function formatClock(ms, locale, placeholder) {
  if (!Number.isFinite(ms)) return placeholder;
  try {
    return new Date(ms).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return placeholder;
  }
}

/** 相对时间只用于“最后联系/最近分享”，不做倒计时，不改变数据口径。 */
export function formatAgo(ms, t) {
  if (!Number.isFinite(ms)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 10) return t('just now');
  if (seconds < 60) return t('{n} s ago').replace('{n}', String(seconds));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return t('{minutes}m ago').replace('{minutes}', String(minutes));
  const hours = Math.floor(minutes / 60);
  return t('{hours}h {minutes}m ago')
    .replace('{hours}', String(hours))
    .replace('{minutes}', String(minutes % 60));
}

export function historyLabel(entry) {
  const route = [entry.origin, entry.destination].filter(Boolean).join(' → ');
  return [entry.callsign || entry.registration || entry.icao, route]
    .filter(Boolean)
    .join(' · ');
}

export function historyEntry(m) {
  return {
    icao: m.icao24,
    callsign: m.callsign || null,
    registration: m.registration || null,
    origin: m.originDetail?.iata || m.originDetail?.icao || null,
    destination: m.destinationDetail?.iata || m.destinationDetail?.icao || null,
    ts: Date.now(),
  };
}

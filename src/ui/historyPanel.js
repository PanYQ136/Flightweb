/**
 * 增强 A / D-UI-1：状态栏内独立紧凑行——历史航迹开关 + 时窗选择 + GCJ 对齐开关。
 * 折叠态（未跟踪目标）整行 hidden，boot 零请求；仅点击才发 /track/local。
 */
import { t } from '../i18n/index.js';
import { getCoordFrame, setCoordFrame } from '../geo/coordFrame.js';

export function createHistoryPanel({
  host,
  getTrackedId,
  getTrackedInfo,
  history,
  storage = globalThis.localStorage,
}) {
  const row = document.createElement('div');
  row.className = 'row hist-row';
  row.hidden = true;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'hist-toggle';
  btn.className = 'hist-btn';
  btn.textContent = t('History track');

  const hours = document.createElement('select');
  hours.id = 'hist-hours';
  hours.setAttribute('aria-label', t('History track'));
  for (const h of [6, 24, 72]) {
    const opt = document.createElement('option');
    opt.value = String(h);
    opt.textContent = t('{n} h', { n: h });
    if (h === 24) opt.selected = true;
    hours.appendChild(opt);
  }

  const state = document.createElement('span');
  state.className = 'v hist-state';
  state.textContent = '';

  const gcjLabel = document.createElement('label');
  gcjLabel.className = 'hist-gcj';
  const gcj = document.createElement('input');
  gcj.type = 'checkbox';
  gcj.id = 'gcj-align';
  gcj.checked = getCoordFrame() === 'gcj';
  gcjLabel.appendChild(gcj);
  gcjLabel.appendChild(document.createTextNode(t('GCJ align')));

  row.append(btn, hours, state, gcjLabel);
  host?.appendChild(row);

  let busy = false;
  const onClick = async () => {
    const id = getTrackedId?.();
    if (!id || busy) return;
    const info = getTrackedInfo?.() ?? null;
    const context = info
      ? {
          callsign: info.callsign,
          dep: info.origin,
          arr: info.destination,
          lat: info.latitude,
          lon: info.longitude,
        }
      : {};
    busy = true;
    state.textContent = '…';
    try {
      const res = await history.load(id, Number(hours.value), context);
      state.textContent = res?.ok
        ? t('{n} points', { n: res.count })
        : t('History unavailable');
    } catch {
      state.textContent = t('History unavailable');
    } finally {
      busy = false;
    }
  };
  btn.addEventListener('click', onClick);

  const onGcj = () => {
    const frame = setCoordFrame(gcj.checked ? 'gcj' : 'wgs');
    try {
      storage?.setItem?.('gev:gcj', frame === 'gcj' ? '1' : '0');
    } catch {
      /* 存储不可用不阻塞切换 */
    }
  };
  gcj.addEventListener('change', onGcj);

  function resetState() {
    state.textContent = '';
  }

  function refresh() {
    const id = getTrackedId?.();
    row.hidden = !id;
  }

  function dispose() {
    btn.removeEventListener('click', onClick);
    gcj.removeEventListener('change', onGcj);
    row.remove();
  }

  return { refresh, resetState, dispose, row };
}

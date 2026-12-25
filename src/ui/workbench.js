/**
 * 底栏「面板」二级层：工作台。
 *
 * 只做 UI 可见性编排，不改变任何面板自身的业务逻辑：
 *  - 每个真实面板一个独立开关（状态、详情、地图控件、相机高度、地图工具、GPU 徽标）；
 *  - 四套预设（监控 / 极简 / 分析 / 演示）一键切；
 *  - 顶部摘要读取 flights.getStats()，打开或手动刷新时才读，不新增轮询。
 *
 * 可见性通过 body 上的 `wb-hide-*` class + CSS 的 display:none 驱动，
 * 所以详情卡/徽标之后才出现也遵循同一状态。
 */

export const WORKBENCH_PANELS = [
  { key: 'flight-status', label: 'Flight status', note: 'Left status stack' },
  {
    key: 'flight-detail',
    label: 'Flight detail',
    note: 'Selected aircraft card',
  },
  {
    key: 'map-controls',
    label: 'Map controls',
    note: 'Compass / locate / view',
  },
  {
    key: 'camera-altitude',
    label: 'Camera altitude',
    note: 'Altitude readout',
  },
  { key: 'map-tools', label: 'Map tools', note: 'Right-side quick tools' },
  {
    key: 'gpu-badge',
    label: 'GPU badge',
    note: 'Live GPU telemetry card',
  },
];

const panelsWith = (overrides = {}) =>
  Object.fromEntries(
    WORKBENCH_PANELS.map((p) => [p.key, Boolean(overrides[p.key])]),
  );

const PRESETS = [
  {
    key: 'monitor',
    label: 'Monitor',
    note: 'Status + detail visible',
    panels: panelsWith({
      'flight-status': true,
      'flight-detail': true,
      'map-controls': true,
      'camera-altitude': true,
      'gpu-badge': true,
    }),
  },
  {
    key: 'minimal',
    label: 'Minimal',
    note: 'Map only',
    panels: panelsWith(),
  },
  {
    key: 'analysis',
    label: 'Analysis',
    note: 'All data panels visible',
    panels: panelsWith(
      Object.fromEntries(WORKBENCH_PANELS.map((p) => [p.key, true])),
    ),
  },
  {
    key: 'demo',
    label: 'Demo',
    note: 'Keep map controls only',
    panels: panelsWith({ 'map-controls': true }),
  },
];

function formatAge(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  return `${min}m`;
}

export function createWorkbench({
  doc = globalThis.document,
  flights,
  t,
  onClose,
}) {
  const root = doc.createElement('section');
  root.id = 'cd-workbench';
  root.className = 'cd-overlay cd-workbench';
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'false');
  root.setAttribute('aria-labelledby', 'wb-title');

  const header = doc.createElement('div');
  header.className = 'cd-overlay-head';
  const title = doc.createElement('b');
  title.id = 'wb-title';
  title.textContent = t('Panel workbench');
  const refreshBtn = doc.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'cd-overlay-action';
  refreshBtn.id = 'wb-refresh';
  refreshBtn.textContent = t('Refresh');
  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'cd-overlay-close';
  closeBtn.id = 'wb-close';
  closeBtn.setAttribute('aria-label', t('Close'));
  closeBtn.textContent = '×';
  header.append(title, refreshBtn, closeBtn);

  const summary = doc.createElement('div');
  summary.className = 'wb-summary';
  summary.id = 'wb-summary';
  summary.setAttribute('role', 'status');
  summary.setAttribute('aria-live', 'polite');

  const presets = doc.createElement('div');
  presets.className = 'wb-presets';
  presets.setAttribute('role', 'group');
  presets.setAttribute('aria-label', t('Workspace presets'));
  const presetButtons = new Map();
  for (const preset of PRESETS) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'wb-preset';
    b.dataset.preset = preset.key;
    b.textContent = t(preset.label);
    b.title = t(preset.note);
    presetButtons.set(preset.key, b);
    presets.appendChild(b);
  }

  const list = doc.createElement('div');
  list.className = 'wb-list';
  const toggles = new Map();
  for (const panel of WORKBENCH_PANELS) {
    const row = doc.createElement('label');
    row.className = 'wb-row';
    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.dataset.panel = panel.key;
    input.checked = true;
    const text = doc.createElement('span');
    text.className = 'wb-row-text';
    const name = doc.createElement('b');
    name.textContent = t(panel.label);
    const note = doc.createElement('small');
    note.textContent = t(panel.note);
    text.append(name, note);
    const switchEl = doc.createElement('span');
    switchEl.className = 'wb-switch';
    switchEl.setAttribute('aria-hidden', 'true');
    const knob = doc.createElement('i');
    switchEl.appendChild(knob);
    row.append(text, input, switchEl);
    toggles.set(panel.key, input);
    list.appendChild(row);
  }

  root.append(header, summary, presets, list);

  const state = Object.fromEntries(WORKBENCH_PANELS.map((p) => [p.key, true]));
  let activePreset = 'analysis';

  const apply = () => {
    for (const panel of WORKBENCH_PANELS) {
      doc.body.classList.toggle(`wb-hide-${panel.key}`, !state[panel.key]);
      const input = toggles.get(panel.key);
      if (input) input.checked = Boolean(state[panel.key]);
    }
    for (const [key, b] of presetButtons) {
      b.classList.toggle('is-active', key === activePreset);
      b.setAttribute('aria-pressed', String(key === activePreset));
    }
  };

  const setPreset = (key) => {
    const preset = PRESETS.find((p) => p.key === key);
    if (!preset) return;
    Object.assign(state, preset.panels);
    activePreset = key;
    apply();
    refresh();
  };

  const syncPresetFromState = () => {
    for (const preset of PRESETS) {
      if (
        WORKBENCH_PANELS.every((p) => state[p.key] === preset.panels[p.key])
      ) {
        activePreset = preset.key;
        apply();
        return;
      }
    }
    activePreset = '';
    apply();
  };

  const refresh = () => {
    const stats = flights?.getStats?.() || {};
    const count = Number.isFinite(stats.count) ? stats.count : 0;
    const source = stats.source || t('Unknown source');
    const age = Number.isFinite(stats.lastUpdate)
      ? formatAge(Date.now() - stats.lastUpdate)
      : '—';
    const status = stats.stale
      ? t('Stale')
      : stats.error
        ? t('Degraded')
        : t('Live');
    const updated = Number.isFinite(stats.lastUpdate)
      ? new Date(stats.lastUpdate).toLocaleTimeString()
      : '—';
    summary.replaceChildren();
    const line1 = doc.createElement('span');
    line1.className = 'wb-summary-main';
    line1.textContent = `${count.toLocaleString()} ${t('aircraft')} · ${status}`;
    const line2 = doc.createElement('span');
    line2.className = 'wb-summary-sub';
    line2.textContent = `${source} · ${t('updated')} ${updated} (${age})`;
    summary.append(line1, line2);
    summary.title = stats.error ? String(stats.error) : '';
  };

  const onToggle = (event) => {
    const target = event.target;
    const key = target?.dataset?.panel;
    if (!key) return;
    state[key] = Boolean(target.checked);
    syncPresetFromState();
    refresh();
  };

  const onPreset = (event) => {
    const key = event.currentTarget?.dataset?.preset;
    if (key) setPreset(key);
  };

  list.addEventListener('change', onToggle);
  for (const b of presetButtons.values()) b.addEventListener('click', onPreset);
  refreshBtn.addEventListener('click', refresh);
  closeBtn.addEventListener('click', () => onClose?.({ restoreFocus: true }));
  apply();

  return {
    element: root,
    isOpen: () => !root.hidden,
    open({ focus = true } = {}) {
      root.hidden = false;
      refresh();
      if (focus) closeBtn.focus?.();
    },
    close({ restoreFocus = false } = {}) {
      root.hidden = true;
      if (restoreFocus) {
        const btn = doc.getElementById('cd-btn-panels');
        btn?.focus?.();
      }
    },
    refresh,
    setPreset,
    dispose() {
      list.removeEventListener('change', onToggle);
      for (const b of presetButtons.values())
        b.removeEventListener('click', onPreset);
      refreshBtn.removeEventListener('click', refresh);
      root.remove();
    },
  };
}

/**
 * 独立 GPU 徽标 + 悬停展开监控卡。
 *
 * - 迷你态只显示主 WebGL context 的 GPU 全名，宽度按内容实测，不省略；
 * - 悬停像左侧航班状态栈一样丝滑展开（宽度/内边距 + grid 0fr→1fr，
 *   果冻弹簧由 panelJelly 统一提供），移出 260ms 后收回迷你态；
 * - 悬停展开时自动临时隐藏被卡片覆盖的其他 HUD 功能组件（三件套、天气台等），
 *   收起后恢复；其他功能组件有重叠时同样避让，不再叠在卡片上。
 * - 展开卡显示实时遥测（显存/温度/功率/利用率曲线 + 参数），数据来自
 *   同源 `/api/gpu`（server.mjs / Vite 共用 provider，底层 nvidia-smi）；
 * - 只在可见时轮询（展开 1s / 收起 4s），页面隐藏时暂停；卸载时清理全部监听。
 */
import { createOverlapHider } from './overlapHider.js';
import {
  GPU_HISTORY_LIMIT,
  SPARK_GEOMETRY,
  buildSparklinePath,
  createGpuHistory,
  formatClockPair,
  formatFan,
  formatGpuLimit,
  formatGpuTime,
  formatPcieLink,
  formatPercent,
  formatPowerW,
  formatTempC,
  formatVramGb,
  formatVramHeadline,
  historyValues,
  metricDomain,
  normalizeGpuTelemetry,
} from './gpuTelemetry.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TELEMETRY_URL = '/api/gpu';
const HOVER_CLOSE_MS = 260;
const POLL_OPEN_MS = 1000;
const POLL_IDLE_MS = 4000;
const MOBILE_QUERY = '(max-width: 720px)';
const PORTRAIT_QUERY = '(max-width: 720px) and (orientation: portrait)';
const OVERLAP_EXPAND_SETTLE_MS = 600;
const OVERLAP_COLLAPSE_SETTLE_MS = 480;

const METRIC_DEFS = [
  { key: 'vram', label: 'VRAM usage' },
  { key: 'temperature', label: 'GPU temperature' },
  { key: 'power', label: 'Power draw' },
  { key: 'utilization', label: 'GPU utilization' },
];

const SPEC_DEFS = [
  {
    key: 'driver',
    label: 'Driver version',
    value: (s) => s?.driverVersion || '—',
  },
  { key: 'pstate', label: 'P-state', value: (s) => s?.pstate || '—' },
  {
    key: 'core',
    label: 'Core clock',
    value: (s) => formatClockPair(s?.graphicsClockMHz, s?.graphicsClockMaxMHz),
  },
  {
    key: 'memclock',
    label: 'Memory clock',
    value: (s) => formatClockPair(s?.memoryClockMHz, s?.memoryClockMaxMHz),
  },
  { key: 'power', label: 'Power limit', value: (s) => formatGpuLimit(s) },
  {
    key: 'vram',
    label: 'VRAM total',
    value: (s) => (s?.vramTotalMB != null ? formatVramGb(s.vramTotalMB) : '—'),
  },
  { key: 'fan', label: 'Fan speed', value: (s) => formatFan(s?.fanPct) },
  { key: 'pcie', label: 'PCIe link', value: (s) => formatPcieLink(s) },
];

function svgNode(doc, tag, attrs = {}) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

function createChipIcon(doc) {
  const svg = svgNode(doc, 'svg', {
    viewBox: '0 0 16 16',
    class: 'gpu-chip-svg',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const add = (tag, attrs) => svg.appendChild(svgNode(doc, tag, attrs));
  add('rect', {
    x: '4.25',
    y: '4.25',
    width: '7.5',
    height: '7.5',
    rx: '1.5',
    class: 'gpu-chip-box',
  });
  add('rect', {
    x: '6.6',
    y: '6.6',
    width: '2.8',
    height: '2.8',
    rx: '0.65',
    class: 'gpu-chip-core',
  });
  for (const x of ['6.2', '9.8']) {
    add('path', { d: `M${x} 1.6V3.9M${x} 12.1V14.4` });
  }
  for (const y of ['6.2', '9.8']) {
    add('path', { d: `M1.6 ${y}H3.9M12.1 ${y}H14.4` });
  }
  return svg;
}

function createSparkline(doc, metric) {
  const { width, height, left, right, top, bottom, axisX } = SPARK_GEOMETRY;
  const svg = svgNode(doc, 'svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'gpu-spark',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const make = (tag, attrs) => svgNode(doc, tag, attrs);
  const defs = make('defs');
  const grad = make('linearGradient', {
    id: `gpu-spark-grad-${metric}`,
    x1: '0',
    y1: '0',
    x2: '0',
    y2: '1',
  });
  grad.appendChild(
    make('stop', {
      offset: '0%',
      class: 'gpu-spark-stop-start',
    }),
  );
  grad.appendChild(
    make('stop', {
      offset: '100%',
      class: 'gpu-spark-stop-end',
    }),
  );
  defs.appendChild(grad);
  svg.appendChild(defs);

  for (const y of [top, (top + bottom) / 2, bottom]) {
    svg.appendChild(
      make('line', {
        x1: left,
        y1: y,
        x2: right,
        y2: y,
        class: 'gpu-spark-grid',
      }),
    );
  }
  const area = make('path', { class: 'gpu-spark-area' });
  area.setAttribute('fill', `url(#gpu-spark-grad-${metric})`);
  area.setAttribute('d', '');
  const line = make('path', { class: 'gpu-spark-line', d: '' });
  const dot = make('circle', {
    class: 'gpu-spark-dot',
    r: '2.4',
    cx: right,
    cy: bottom,
  });
  const axisMax = make('text', {
    x: axisX,
    y: top + 4,
    class: 'gpu-spark-axis',
  });
  const axisMin = make('text', {
    x: axisX,
    y: bottom + 3,
    class: 'gpu-spark-axis',
  });
  svg.append(area, line, dot, axisMax, axisMin);
  return { svg, area, line, dot, axisMax, axisMin };
}

function axisText(value, unit) {
  if (unit === '%') return `${Math.round(value)}%`;
  if (unit === '°C') return `${Math.round(value)}°`;
  if (unit === 'W') return `${Math.round(value)}W`;
  return String(Math.round(value));
}

function peakText(values, formatter) {
  if (!values.length) return '—';
  return formatter(Math.max(...values));
}

export function createGpuBadge({
  host,
  t,
  gpuLabel,
  doc = globalThis.document,
  win = globalThis,
  fetchImpl = (...args) => globalThis.fetch(...args),
  pollOpenMs = POLL_OPEN_MS,
  pollIdleMs = POLL_IDLE_MS,
  historyLimit = GPU_HISTORY_LIMIT,
  overlapExpandMs = OVERLAP_EXPAND_SETTLE_MS,
  overlapCollapseMs = OVERLAP_COLLAPSE_SETTLE_MS,
}) {
  const displayGpu = gpuLabel || t('GPU model unreadable');
  const root = doc.createElement('section');
  root.id = 'gpu-badge';
  root.className = 'gpu-badge';
  root.dataset.expanded = 'false';
  root.dataset.state = 'loading';
  root.dataset.measure = 'true';
  root.tabIndex = 0;
  root.setAttribute('role', 'button');
  root.setAttribute('aria-expanded', 'false');
  root.setAttribute('aria-controls', 'gpu-fold');

  const head = doc.createElement('div');
  head.className = 'gpu-head';
  const iconWrap = doc.createElement('span');
  iconWrap.className = 'gpu-chip-icon';
  iconWrap.appendChild(createChipIcon(doc));
  const nameEl = doc.createElement('span');
  nameEl.id = 'gpu-label';
  nameEl.className = 'gpu-name';
  nameEl.textContent = displayGpu;
  const pulse = doc.createElement('span');
  pulse.className = 'gpu-pulse';
  pulse.dataset.state = 'loading';
  pulse.setAttribute('aria-hidden', 'true');
  head.append(iconWrap, nameEl, pulse);

  const fold = doc.createElement('div');
  fold.id = 'gpu-fold';
  fold.className = 'gpu-fold';
  fold.inert = true;
  const foldInner = doc.createElement('div');
  foldInner.className = 'gpu-fold-inner';
  const body = doc.createElement('div');
  body.className = 'gpu-body';

  const meta = doc.createElement('div');
  meta.className = 'gpu-meta';
  const status = doc.createElement('span');
  status.className = 'gpu-status';
  const statusDot = doc.createElement('i');
  statusDot.setAttribute('aria-hidden', 'true');
  const statusText = doc.createElement('span');
  statusText.className = 'gpu-status-text';
  status.append(statusDot, statusText);
  const updated = doc.createElement('span');
  updated.className = 'gpu-updated';
  meta.append(status, updated);

  const fallback = doc.createElement('div');
  fallback.className = 'gpu-fallback';
  fallback.hidden = true;
  const fallbackTitle = doc.createElement('b');
  fallbackTitle.className = 'gpu-fallback-title';
  const fallbackText = doc.createElement('span');
  fallbackText.className = 'gpu-fallback-text';
  fallback.append(fallbackTitle, fallbackText);

  const live = doc.createElement('div');
  live.className = 'gpu-live';
  live.hidden = true;
  const metricsWrap = doc.createElement('div');
  metricsWrap.className = 'gpu-metrics';
  const metricTiles = new Map();
  for (const def of METRIC_DEFS) {
    const tile = doc.createElement('div');
    tile.className = 'gpu-metric';
    tile.dataset.metric = def.key;
    const tileHead = doc.createElement('div');
    tileHead.className = 'gpu-metric-head';
    const labelEl = doc.createElement('span');
    labelEl.className = 'gpu-metric-label';
    const valueEl = doc.createElement('span');
    valueEl.className = 'gpu-metric-value';
    tileHead.append(labelEl, valueEl);
    const spark = createSparkline(doc, def.key);
    const foot = doc.createElement('div');
    foot.className = 'gpu-metric-foot';
    const noteEl = doc.createElement('span');
    noteEl.className = 'gpu-metric-note';
    const extraEl = doc.createElement('span');
    extraEl.className = 'gpu-metric-extra';
    foot.append(noteEl, extraEl);
    tile.append(tileHead, spark.svg, foot);
    metricsWrap.appendChild(tile);
    metricTiles.set(def.key, {
      def,
      tile,
      labelEl,
      valueEl,
      noteEl,
      extraEl,
      spark,
    });
  }

  const specsWrap = doc.createElement('div');
  specsWrap.className = 'gpu-specs';
  const specRows = new Map();
  for (const def of SPEC_DEFS) {
    const row = doc.createElement('div');
    row.className = 'gpu-spec';
    row.dataset.spec = def.key;
    const labelEl = doc.createElement('span');
    labelEl.className = 'gpu-spec-label';
    const valueEl = doc.createElement('span');
    valueEl.className = 'gpu-spec-value';
    row.append(labelEl, valueEl);
    specsWrap.appendChild(row);
    specRows.set(def.key, { def, labelEl, valueEl });
  }
  live.append(metricsWrap, specsWrap);

  const foot = doc.createElement('div');
  foot.className = 'gpu-foot';
  const sourceEl = doc.createElement('span');
  sourceEl.className = 'gpu-foot-source';
  const windowEl = doc.createElement('span');
  windowEl.className = 'gpu-foot-window';
  foot.append(sourceEl, windowEl);

  body.append(meta, fallback, live, foot);
  foldInner.appendChild(body);
  fold.appendChild(foldInner);
  root.append(head, fold);

  const history = createGpuHistory(historyLimit);
  const overlapHider = createOverlapHider({ doc, exclude: root });
  let state = 'loading';
  let expanded = false;
  let hovering = false;
  let pointerFocus = false;
  let lastPointerType = 'mouse';
  let closeTimer = 0;
  let pollTimer = 0;
  let overlapTimer = 0;
  let overlapFrame = 0;
  let overlapSettled = false;
  let lastExpandedRect = null;
  let lastExpandedViewport = '';
  let abortCtrl = null;
  let disposed = false;

  function paintStaticCopy() {
    root.setAttribute('aria-label', `${t('GPU details')}: ${displayGpu}`);
    const statusKey =
      state === 'live'
        ? 'Live telemetry'
        : state === 'stale' || state === 'error'
          ? 'Telemetry read failed'
          : state === 'offline'
            ? 'Unavailable'
            : 'Connecting…';
    statusText.textContent = t(statusKey);
    for (const entry of metricTiles.values()) {
      entry.labelEl.textContent = t(entry.def.label);
    }
    for (const entry of specRows.values()) {
      entry.labelEl.textContent = t(entry.def.label);
    }
    sourceEl.textContent = `${t('Data source')} · nvidia-smi`;
    windowEl.textContent = t('Last 60 seconds');
  }

  function paintMetric(metric, sample) {
    const entry = metricTiles.get(metric);
    if (!entry) return;
    const values = historyValues(history.samples, metric);
    const domain = metricDomain(metric, values, sample);
    const geometry = buildSparklinePath(values, domain, SPARK_GEOMETRY);
    const { line, area, dot, axisMax, axisMin } = entry.spark;
    line.setAttribute('d', geometry.line);
    area.setAttribute('d', geometry.area);
    axisMax.textContent = axisText(domain.max, domain.unit);
    axisMin.textContent = axisText(domain.min, domain.unit);
    if (geometry.dot) {
      dot.setAttribute('cx', geometry.dot.x.toFixed(2));
      dot.setAttribute('cy', geometry.dot.y.toFixed(2));
      dot.style.visibility = 'visible';
    } else {
      dot.style.visibility = 'hidden';
    }

    if (metric === 'vram') {
      entry.valueEl.textContent = formatVramHeadline(sample);
      entry.noteEl.textContent = formatPercent(sample?.vramPct, 1);
      entry.extraEl.textContent =
        sample?.vramFreeMB != null
          ? t('{value} free', { value: formatVramGb(sample.vramFreeMB) })
          : '—';
    } else if (metric === 'temperature') {
      entry.valueEl.textContent = formatTempC(sample?.temperatureC);
      entry.noteEl.textContent = t('Peak {value}', {
        value: peakText(values, formatTempC),
      });
      entry.extraEl.textContent = sample?.pstate || '—';
    } else if (metric === 'power') {
      entry.valueEl.textContent = formatPowerW(sample?.powerW);
      entry.noteEl.textContent = t('Limit {value}', {
        value: formatGpuLimit(sample),
      });
      entry.extraEl.textContent = t('Peak {value}', {
        value: peakText(values, formatPowerW),
      });
    } else {
      entry.valueEl.textContent = formatPercent(sample?.utilizationPct, 0);
      entry.noteEl.textContent = t('Peak {value}', {
        value: peakText(values, formatPercent),
      });
      entry.extraEl.textContent = t('Memory {value}', {
        value: formatPercent(sample?.memoryUtilizationPct, 0),
      });
    }
  }

  function paintFallback() {
    if (state === 'offline') {
      fallbackTitle.textContent = t('GPU telemetry unavailable');
      fallbackText.textContent = t(
        'This device does not expose NVIDIA GPU telemetry (nvidia-smi).',
      );
    } else {
      fallbackTitle.textContent = t('Telemetry read failed');
      fallbackText.textContent = t(
        'Check that the local server is running and try again.',
      );
    }
  }

  function render() {
    const latest = history.samples[history.samples.length - 1] || null;
    root.dataset.state = state;
    pulse.dataset.state =
      state === 'live'
        ? 'live'
        : state === 'offline' || state === 'error' || state === 'stale'
          ? 'offline'
          : 'loading';
    paintStaticCopy();
    const hasCurves =
      Boolean(latest) && (state === 'live' || state === 'stale');
    live.hidden = !hasCurves;
    fallback.hidden = !(state === 'offline' || state === 'error');
    foot.hidden = !hasCurves;
    if (hasCurves) {
      for (const metric of metricTiles.keys()) paintMetric(metric, latest);
      for (const entry of specRows.values()) {
        entry.valueEl.textContent = entry.def.value(latest);
      }
      updated.textContent = `${t('Updated')} ${formatGpuTime(latest.timestamp)}`;
    } else {
      updated.textContent = '—';
    }
    paintFallback();
    scheduleOverlapRefresh();
  }

  function clearCloseTimer() {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
  }

  function clearPollTimer() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    }
  }

  function clearOverlapTimer() {
    if (overlapTimer) {
      clearTimeout(overlapTimer);
      overlapTimer = 0;
    }
  }

  function clearOverlapFrame() {
    if (overlapFrame) {
      clearTimeout(overlapFrame);
      overlapFrame = 0;
    }
  }

  function viewportKey() {
    const width = win.innerWidth ?? doc.documentElement?.clientWidth ?? 0;
    const height = win.innerHeight ?? doc.documentElement?.clientHeight ?? 0;
    return `${width}x${height}`;
  }

  function computedRootStyle() {
    try {
      return win.getComputedStyle?.(root) || null;
    } catch {
      return null;
    }
  }

  /**
   * 悬停刚开始、卡片仍是迷你尺寸时，估算展开后的最终占位矩形，用于在
   * 过渡第一帧前就把正下方的组件隐藏掉，避免动画过程中短暂叠压。
   */
  function predictedExpandedRect() {
    const rect = root.getBoundingClientRect();
    const portrait = Boolean(win.matchMedia?.(PORTRAIT_QUERY)?.matches);
    const cs = computedRootStyle();
    let targetW = rect.width;
    if (!portrait) {
      const cssW = parseFloat(cs?.getPropertyValue?.('--gpu-card-w') || '');
      const cardW = Number.isFinite(cssW) && cssW > 0 ? cssW : 380;
      const cssMaxW = parseFloat(cs?.maxWidth || '');
      const maxW = Number.isFinite(cssMaxW) && cssMaxW > 0 ? cssMaxW : Infinity;
      targetW = Math.min(cardW, maxW);
    }
    const innerH = Number(foldInner.scrollHeight) || 0;
    const cssMaxH = parseFloat(cs?.maxHeight || '');
    const maxH = Number.isFinite(cssMaxH) && cssMaxH > 0 ? cssMaxH : Infinity;
    // 折叠→展开：上下 padding 增加 8px，标题 padding-bottom + margin 增加 16px。
    const targetH = Math.min(maxH, rect.height + innerH + 24);
    const left = portrait ? rect.left : rect.right - targetW;
    return {
      left,
      top: rect.top,
      right: left + targetW,
      bottom: rect.top + targetH,
      width: targetW,
      height: targetH,
    };
  }

  function footprintForExpand() {
    const key = viewportKey();
    if (lastExpandedRect && lastExpandedViewport === key) {
      return lastExpandedRect;
    }
    return predictedExpandedRect();
  }

  function updateOverlapWithActualRect() {
    if (disposed || !expanded) return;
    const rect = root.getBoundingClientRect();
    if (!rect || !(rect.width > 0)) return;
    lastExpandedRect = rect;
    lastExpandedViewport = viewportKey();
    overlapHider.update(rect);
  }

  function scheduleOverlapRefresh() {
    if (overlapFrame || disposed || !expanded || !overlapSettled) return;
    overlapFrame = setTimeout(() => {
      overlapFrame = 0;
      if (expanded && overlapSettled && !disposed) {
        updateOverlapWithActualRect();
      }
    }, 0);
  }

  function scheduleOverlapSettle() {
    clearOverlapTimer();
    overlapSettled = false;
    overlapTimer = setTimeout(() => {
      overlapTimer = 0;
      if (disposed || !expanded) return;
      overlapSettled = true;
      updateOverlapWithActualRect();
    }, overlapExpandMs);
  }

  function scheduleOverlapRestore() {
    clearOverlapTimer();
    clearOverlapFrame();
    overlapSettled = false;
    overlapTimer = setTimeout(() => {
      overlapTimer = 0;
      if (!expanded) overlapHider.restore();
    }, overlapCollapseMs);
  }

  function schedulePoll() {
    clearPollTimer();
    if (disposed || doc.hidden) return;
    const delay = expanded ? pollOpenMs : pollIdleMs;
    pollTimer = setTimeout(() => {
      pollTimer = 0;
      void fetchAndSchedule();
    }, delay);
  }

  async function fetchOnce() {
    if (disposed) return;
    if (abortCtrl) abortCtrl.abort();
    abortCtrl =
      typeof win.AbortController === 'function'
        ? new win.AbortController()
        : null;
    try {
      const response = await fetchImpl(TELEMETRY_URL, {
        cache: 'no-store',
        signal: abortCtrl?.signal,
      });
      if (!response || !response.ok) {
        throw new Error(`http-${response?.status || 0}`);
      }
      const payload = await response.json();
      if (disposed) return;
      const sample = normalizeGpuTelemetry(payload);
      if (sample) {
        history.push(sample);
        state = 'live';
      } else {
        state = 'offline';
      }
    } catch (error) {
      if (disposed || error?.name === 'AbortError') return;
      state = history.samples.length ? 'stale' : 'error';
    }
    render();
  }

  async function fetchAndSchedule() {
    await fetchOnce();
    schedulePoll();
  }

  function requestNow() {
    clearPollTimer();
    void fetchAndSchedule();
  }

  function applyExpanded(next) {
    if (expanded === next) return;
    if (next) {
      clearOverlapTimer();
      clearOverlapFrame();
      overlapSettled = false;
      // 先按最终展开占位隐藏重叠组件，再启动展开动画，避免第一帧压住三件套。
      overlapHider.update(footprintForExpand());
    }
    expanded = next;
    root.dataset.expanded = String(next);
    root.setAttribute('aria-expanded', String(next));
    fold.inert = !next;
    if (next) {
      clearCloseTimer();
      render();
      requestNow();
      scheduleOverlapSettle();
    } else {
      schedulePoll();
      scheduleOverlapRestore();
    }
  }

  function measureMiniWidth() {
    if (!root.isConnected) return;
    if (win.matchMedia?.(MOBILE_QUERY)?.matches) {
      root.style.removeProperty('--gpu-mini-w');
      root.removeAttribute('data-measure');
      return;
    }
    root.dataset.measure = 'true';
    const width = Math.ceil(root.getBoundingClientRect().width || 0);
    root.removeAttribute('data-measure');
    if (width > 0) root.style.setProperty('--gpu-mini-w', `${width}px`);
  }

  function onPointerEnter(event) {
    if (
      event.pointerType &&
      event.pointerType !== 'mouse' &&
      event.pointerType !== 'pen'
    ) {
      return;
    }
    hovering = true;
    clearCloseTimer();
    applyExpanded(true);
  }

  function onPointerLeave(event) {
    if (
      event.pointerType &&
      event.pointerType !== 'mouse' &&
      event.pointerType !== 'pen'
    ) {
      return;
    }
    hovering = false;
    if (!expanded) return;
    clearCloseTimer();
    closeTimer = setTimeout(() => {
      closeTimer = 0;
      if (!hovering && expanded) applyExpanded(false);
    }, HOVER_CLOSE_MS);
  }

  function onRootPointerDown(event) {
    lastPointerType = event.pointerType || 'mouse';
    pointerFocus = true;
    setTimeout(() => {
      pointerFocus = false;
    }, 0);
  }

  function onDocPointerDown(event) {
    if (event.pointerType !== 'touch') return;
    if (expanded && !root.contains(event.target)) applyExpanded(false);
  }

  function onFocus() {
    if (pointerFocus) return;
    clearCloseTimer();
    applyExpanded(true);
  }

  function onBlur() {
    if (hovering) return;
    if (expanded) applyExpanded(false);
  }

  function onClick(event) {
    if (lastPointerType !== 'touch') return;
    event.preventDefault?.();
    applyExpanded(!expanded);
  }

  function onKeyDown(event) {
    if (
      event.key === 'Enter' ||
      event.key === ' ' ||
      event.key === 'Spacebar'
    ) {
      event.preventDefault();
      applyExpanded(!expanded);
    }
  }

  function onDocKeyDown(event) {
    if (event.key === 'Escape' && expanded) applyExpanded(false);
  }

  function onVisibilityChange() {
    if (doc.hidden) {
      clearPollTimer();
    } else if (!pollTimer && !disposed) {
      requestNow();
    }
  }

  function onResize() {
    if (!expanded) {
      measureMiniWidth();
      return;
    }
    lastExpandedRect = null;
    clearOverlapFrame();
    overlapFrame = setTimeout(() => {
      overlapFrame = 0;
      if (!expanded || disposed) return;
      if (overlapSettled) updateOverlapWithActualRect();
      else overlapHider.update(predictedExpandedRect());
    }, 0);
  }

  root.addEventListener('pointerenter', onPointerEnter);
  root.addEventListener('pointerleave', onPointerLeave);
  root.addEventListener('pointerdown', onRootPointerDown, true);
  root.addEventListener('focus', onFocus);
  root.addEventListener('blur', onBlur);
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKeyDown);
  doc.addEventListener('pointerdown', onDocPointerDown, true);
  doc.addEventListener('keydown', onDocKeyDown, true);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  win.addEventListener('resize', onResize);

  const targetHost = host || doc.body;
  targetHost.appendChild(root);
  paintStaticCopy();
  render();
  measureMiniWidth();
  schedulePoll();
  requestNow();

  return {
    element: root,
    history,
    expand: () => applyExpanded(true),
    collapse: () => applyExpanded(false),
    refresh() {
      render();
      if (!expanded) measureMiniWidth();
    },
    get expanded() {
      return expanded;
    },
    get state() {
      return state;
    },
    dispose() {
      disposed = true;
      clearCloseTimer();
      clearPollTimer();
      clearOverlapTimer();
      clearOverlapFrame();
      overlapHider.restore();
      abortCtrl?.abort();
      root.removeEventListener('pointerenter', onPointerEnter);
      root.removeEventListener('pointerleave', onPointerLeave);
      root.removeEventListener('pointerdown', onRootPointerDown, true);
      root.removeEventListener('focus', onFocus);
      root.removeEventListener('blur', onBlur);
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKeyDown);
      doc.removeEventListener('pointerdown', onDocPointerDown, true);
      doc.removeEventListener('keydown', onDocKeyDown, true);
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      win.removeEventListener('resize', onResize);
      root.remove();
    },
  };
}

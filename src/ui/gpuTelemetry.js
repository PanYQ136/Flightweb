/**
 * GPU 徽标纯数据层：遥测归一化、60 秒环形历史、指标域与 SVG 曲线几何。
 * 不碰 DOM，便于单测；所有缺失/非法数值都落为 null / '—'，不编造读数。
 */
export const GPU_HISTORY_LIMIT = 60;
export const GPU_METRIC_KEYS = Object.freeze([
  'vram',
  'temperature',
  'power',
  'utilization',
]);

export const SPARK_GEOMETRY = Object.freeze({
  width: 168,
  height: 46,
  left: 2,
  right: 140,
  top: 6,
  bottom: 38,
  axisX: 144,
});

const finiteNonNegative = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

const round1 = (value) => Math.round(value * 10) / 10;

/** Normalize one `/api/gpu` payload; returns null when live telemetry is absent. */
export function normalizeGpuTelemetry(payload, now = Date.now) {
  if (
    !payload ||
    payload.available !== true ||
    !payload.gpu ||
    typeof payload.gpu !== 'object'
  ) {
    return null;
  }
  const g = payload.gpu;
  const name = typeof g.name === 'string' ? g.name.trim() : '';
  if (!name) return null;

  const vramUsedMB = finiteNonNegative(g.vramUsedMB);
  const vramTotalMB = finiteNonNegative(g.vramTotalMB);
  const vramFreeMB = finiteNonNegative(g.vramFreeMB);
  let vramPct = finiteNonNegative(g.vramPct);
  if (vramPct === null && vramUsedMB !== null && vramTotalMB) {
    vramPct = round1((vramUsedMB / vramTotalMB) * 100);
  }
  const timestamp =
    finiteNonNegative(payload.timestamp) ??
    finiteNonNegative(typeof now === 'function' ? now() : now) ??
    Date.now();

  return {
    timestamp,
    name,
    vendor: typeof g.vendor === 'string' ? g.vendor : null,
    driverVersion: typeof g.driverVersion === 'string' ? g.driverVersion : null,
    pstate: typeof g.pstate === 'string' ? g.pstate : null,
    temperatureC: finiteNonNegative(g.temperatureC),
    fanPct: finiteNonNegative(g.fanPct),
    utilizationPct: finiteNonNegative(g.utilizationPct),
    memoryUtilizationPct: finiteNonNegative(g.memoryUtilizationPct),
    vramUsedMB,
    vramTotalMB,
    vramFreeMB,
    vramPct,
    powerW: finiteNonNegative(g.powerW),
    powerLimitW: finiteNonNegative(g.powerLimitW),
    powerMaxW: finiteNonNegative(g.powerMaxW),
    graphicsClockMHz: finiteNonNegative(g.graphicsClockMHz),
    graphicsClockMaxMHz: finiteNonNegative(g.graphicsClockMaxMHz),
    memoryClockMHz: finiteNonNegative(g.memoryClockMHz),
    memoryClockMaxMHz: finiteNonNegative(g.memoryClockMaxMHz),
    pcieGen: finiteNonNegative(g.pcieGen),
    pcieGenMax: finiteNonNegative(g.pcieGenMax),
    pcieWidth: finiteNonNegative(g.pcieWidth),
    pcieWidthMax: finiteNonNegative(g.pcieWidthMax),
  };
}

/** Fixed-capacity sample ring; duplicate timestamps replace the last point. */
export function createGpuHistory(limit = GPU_HISTORY_LIMIT) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : GPU_HISTORY_LIMIT;
  const samples = [];
  return {
    samples,
    push(sample) {
      if (!sample || typeof sample !== 'object') return false;
      const last = samples[samples.length - 1];
      if (last && last.timestamp === sample.timestamp) {
        samples[samples.length - 1] = sample;
        return false;
      }
      samples.push(sample);
      if (samples.length > max) samples.splice(0, samples.length - max);
      return true;
    },
    clear() {
      samples.length = 0;
    },
  };
}

export function metricRawValue(metric, sample) {
  if (!sample) return null;
  switch (metric) {
    case 'vram':
      return finiteNonNegative(sample.vramPct);
    case 'temperature':
      return finiteNonNegative(sample.temperatureC);
    case 'power':
      return finiteNonNegative(sample.powerW);
    case 'utilization':
      return finiteNonNegative(sample.utilizationPct);
    default:
      return null;
  }
}

export function historyValues(samples, metric) {
  const out = [];
  for (const sample of samples || []) {
    const value = metricRawValue(metric, sample);
    if (value !== null) out.push(value);
  }
  return out;
}

function niceDomain(minValue, maxValue, step, minSpan, floor) {
  if (!Number.isFinite(minValue) || !Number.isFinite(maxValue)) {
    return { min: floor, max: floor + minSpan };
  }
  let min = Math.floor((minValue - step / 2) / step) * step;
  let max = Math.ceil((maxValue + step / 2) / step) * step;
  min = Math.max(floor, min);
  if (max - min < minSpan) max = min + minSpan;
  return { min, max };
}

/** Y-axis domain for a metric chart. Fixed where 0–100% is meaningful. */
export function metricDomain(metric, values = [], sample = null) {
  const finite = (values || []).filter(Number.isFinite);
  if (metric === 'vram' || metric === 'utilization') {
    return { min: 0, max: 100, unit: '%' };
  }
  if (metric === 'temperature') {
    const lo = finite.length ? Math.min(...finite) : null;
    const hi = finite.length ? Math.max(...finite) : null;
    return { ...niceDomain(lo, hi, 5, 10, 0), unit: '°C' };
  }
  if (metric === 'power') {
    const peak = finite.length ? Math.max(...finite) : 0;
    const limit = finiteNonNegative(sample?.powerLimitW);
    const maxRaw = limit && limit > 0 ? limit : Math.max(peak * 1.2, 10);
    return { min: 0, max: Math.ceil(maxRaw / 5) * 5, unit: 'W' };
  }
  return { min: 0, max: 100, unit: '' };
}

/**
 * Smooth sparkline geometry in SVG user units. Single sample draws a flat
 * segment plus right-edge dot so a live value is visible immediately.
 */
export function buildSparklinePath(
  values,
  domain = { min: 0, max: 100 },
  geometry = SPARK_GEOMETRY,
) {
  const clean = (values || [])
    .map(Number)
    .filter((value) => Number.isFinite(value));
  const min = Number.isFinite(domain?.min) ? Number(domain.min) : 0;
  const max =
    Number.isFinite(domain?.max) && domain.max > min
      ? Number(domain.max)
      : min + 1;
  const base = { line: '', area: '', dot: null, count: clean.length, min, max };
  if (!clean.length) return base;

  const { left, right, top, bottom } = geometry;
  const clamp = (value) => Math.min(max, Math.max(min, value));
  const yOf = (value) =>
    bottom - ((clamp(value) - min) / (max - min)) * (bottom - top);
  const f = (value) => value.toFixed(2);

  if (clean.length === 1) {
    const y = yOf(clean[0]);
    const line = `M${f(left)} ${f(y)} L${f(right)} ${f(y)}`;
    const area = `${line} L${f(right)} ${f(bottom)} L${f(left)} ${f(bottom)} Z`;
    return { ...base, line, area, dot: { x: right, y } };
  }

  const points = clean.map((value, index) => ({
    x: left + (index / (clean.length - 1)) * (right - left),
    y: yOf(value),
  }));
  let line = `M${f(points[0].x)} ${f(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const current = points[i];
    const next = points[i + 1];
    const midX = (current.x + next.x) / 2;
    const midY = (current.y + next.y) / 2;
    line += ` Q${f(current.x)} ${f(current.y)} ${f(midX)} ${f(midY)}`;
  }
  const last = points[points.length - 1];
  line += ` L${f(last.x)} ${f(last.y)}`;
  const area = `${line} L${f(last.x)} ${f(bottom)} L${f(points[0].x)} ${f(bottom)} Z`;
  return {
    ...base,
    line,
    area,
    dot: { x: last.x, y: last.y },
  };
}

export function formatVramGb(mb) {
  const n = finiteNonNegative(mb);
  if (n === null) return '—';
  if (n >= 1024) return `${(n / 1024).toFixed(1)} GB`;
  return `${Math.round(n)} MB`;
}

export function formatVramHeadline(sample) {
  const used = finiteNonNegative(sample?.vramUsedMB);
  const total = finiteNonNegative(sample?.vramTotalMB);
  if (used === null && total === null) return '—';
  if (used !== null && total !== null) {
    return `${formatVramGb(used)} / ${formatVramGb(total)}`;
  }
  return formatVramGb(used ?? total);
}

export function formatTempC(value) {
  const n = finiteNonNegative(value);
  return n === null ? '—' : `${Math.round(n)}°C`;
}

export function formatPowerW(value) {
  const n = finiteNonNegative(value);
  if (n === null) return '—';
  return `${n.toFixed(n >= 100 ? 0 : 1)} W`;
}

export function formatPercent(value, digits = 0) {
  const n = finiteNonNegative(value);
  if (n === null) return '—';
  return `${n.toFixed(digits)}%`;
}

export function formatClockPair(current, max) {
  const cur = finiteNonNegative(current);
  const cap = finiteNonNegative(max);
  if (cur === null) return '—';
  if (cap === null) return `${Math.round(cur)} MHz`;
  return `${Math.round(cur)} / ${Math.round(cap)} MHz`;
}

export function formatPcieLink(sample) {
  const gen = finiteNonNegative(sample?.pcieGen);
  const width = finiteNonNegative(sample?.pcieWidth);
  if (gen === null || width === null) return '—';
  return `Gen ${Math.round(gen)} ×${Math.round(width)}`;
}

export function formatGpuLimit(sample) {
  const limit = finiteNonNegative(sample?.powerLimitW);
  const max = finiteNonNegative(sample?.powerMaxW);
  const value = limit ?? max;
  return value === null ? '—' : formatPowerW(value);
}

export function formatFan(value) {
  return formatPercent(value, 0);
}

export function formatGpuTime(timestamp) {
  const ms = finiteNonNegative(timestamp);
  if (ms === null) return '—';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '—';
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

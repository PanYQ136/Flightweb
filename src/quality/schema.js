/**
 * 画质设置的单一事实源：分组、默认值、范围、依赖、格式化和持久化清洗。
 *
 * 这里刻意不 import Cesium：schema 可在 node --test 中直接验证；真正写
 * Viewer/Scene 的官方属性在 apply.js。所有分组 id 与 UI 的二级页一一对应。
 */
import { QUALITY_SECTIONS } from './qualitySections.js';

export { QUALITY_SECTIONS } from './qualitySections.js';

export const QUALITY_STORAGE_KEY = 'gev:quality-settings-v1';
export const QUALITY_SETTINGS_VERSION = 1;

export const QUALITY_ROW_BY_ID = new Map();
export const QUALITY_ROW_BY_KEY = new Map();
for (const section of QUALITY_SECTIONS) {
  for (const row of section.rows) {
    QUALITY_ROW_BY_ID.set(row.id, { ...row, section });
    if (!QUALITY_ROW_BY_KEY.has(row.key)) {
      QUALITY_ROW_BY_KEY.set(row.key, { ...row, section });
    }
  }
}

export const QUALITY_SETTING_ROWS = [...QUALITY_ROW_BY_ID.values()].filter(
  (row) => row.type !== 'info',
);

export function resolveDefault(row, profile = {}) {
  return typeof row.default === 'function' ? row.default(profile) : row.default;
}

export function qualityDefaults(profile = {}) {
  const state = {};
  for (const row of QUALITY_SECTION_ROWS()) {
    if (row.type === 'info') continue;
    state[row.key] = resolveDefault(row, profile);
  }
  return state;
}

function QUALITY_SECTION_ROWS() {
  return QUALITY_SECTIONS.flatMap((section) => section.rows);
}

export function msaaSamplesForAntiAliasing(value) {
  if (value === 'msaa2') return 2;
  if (value === 'msaa4' || value === 'msaa4fxaa') return 4;
  return 1;
}

export function normalizeQualitySettings(input, profile = {}) {
  const state = qualityDefaults(profile);
  if (!input || typeof input !== 'object') return state;
  for (const row of QUALITY_SETTING_ROWS) {
    if (!Object.hasOwn(input, row.key)) continue;
    const raw = input[row.key];
    if (row.type === 'switch') {
      if (typeof raw === 'boolean') state[row.key] = raw;
      continue;
    }
    if (row.type === 'slider') {
      const number = Number(raw);
      if (!Number.isFinite(number)) continue;
      const min = Number(row.min);
      const max = Number(row.max);
      const step = Number(row.step) || 0.01;
      const snapped = Math.round((number - min) / step) * step + min;
      state[row.key] = Number(Math.min(max, Math.max(min, snapped)).toFixed(6));
      continue;
    }
    if (row.type === 'wheel') {
      const optionValue = (row.options || []).find(
        (candidate) => String(candidate.value) === String(raw),
      );
      if (optionValue) state[row.key] = optionValue.value;
    }
  }
  return state;
}

export function rowEnabled(row, state) {
  if (!row?.dependsOn?.length) return true;
  return row.dependsOn.every((dependency) => {
    if (!Object.hasOwn(state, dependency.key)) return false;
    return state[dependency.key] === dependency.equals;
  });
}

function optionLabel(row, value, locale) {
  const found = (row.options || []).find(
    (candidate) => String(candidate.value) === String(value),
  );
  return found ? (locale === 'zh' ? found.zh : found.en) : String(value ?? '');
}

export function formatValue(row, value, locale = 'zh') {
  if (!row) return String(value ?? '');
  if (row.type === 'switch') {
    return value
      ? locale === 'zh'
        ? '开启'
        : 'On'
      : locale === 'zh'
        ? '关闭'
        : 'Off';
  }
  if (row.type === 'wheel') return optionLabel(row, value, locale);
  if (row.type === 'info') return String(value ?? '—');
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '—');
  const decimals = Number.isInteger(row.decimals) ? row.decimals : 0;
  const text = number.toFixed(decimals);
  return `${text}${row.unit || ''}`;
}

export function formatRange(row, locale = 'zh') {
  if (row.type === 'switch') return locale === 'zh' ? '开 / 关' : 'On / Off';
  if (row.type === 'wheel') {
    return row.options
      .map((candidate) => (locale === 'zh' ? candidate.zh : candidate.en))
      .join(' / ');
  }
  if (row.type === 'slider') {
    return `${row.min}–${row.max}${row.unit || ''}`;
  }
  return locale === 'zh' ? '只读能力探测' : 'Read-only capability probe';
}

export function formatDefault(row, profile, locale = 'zh') {
  return formatValue(row, resolveDefault(row, profile), locale);
}

export function dependencyLabel(row, locale = 'zh') {
  if (!row.dependsOn?.length) return '';
  return row.dependsOn
    .map((dependency) => {
      const parent = QUALITY_ROW_BY_KEY.get(dependency.key);
      const name = parent
        ? locale === 'zh'
          ? parent.zh
          : parent.en
        : dependency.key;
      return `${name} = ${
        parent
          ? formatValue(parent, dependency.equals, locale)
          : dependency.equals
            ? locale === 'zh'
              ? '开启'
              : 'On'
            : locale === 'zh'
              ? '关闭'
              : 'Off'
      }`;
    })
    .join('，');
}

export function qualitySummary(state, profile, locale = 'zh') {
  const rows = {
    antiAliasing: QUALITY_ROW_BY_KEY.get('antiAliasing'),
    hdr: QUALITY_ROW_BY_KEY.get('hdr'),
    shadowsEnabled: QUALITY_ROW_BY_KEY.get('shadowsEnabled'),
    globeSse: QUALITY_ROW_BY_KEY.get('globeSse'),
    toneMapping: QUALITY_ROW_BY_KEY.get('toneMapping'),
  };
  const aa = formatValue(rows.antiAliasing, state.antiAliasing, locale);
  const hdr = formatValue(rows.hdr, state.hdr, locale);
  const shadows = formatValue(
    rows.shadowsEnabled,
    state.shadowsEnabled,
    locale,
  );
  const sse = formatValue(rows.globeSse, state.globeSse, locale);
  const tone = state.hdr
    ? formatValue(rows.toneMapping, state.toneMapping, locale)
    : locale === 'zh'
      ? '关闭'
      : 'Off';
  return locale === 'zh'
    ? `${aa} · HDR ${hdr} · 阴影 ${shadows} · SSE ${sse} · 色调 ${tone}`
    : `${aa} · HDR ${hdr} · Shadows ${shadows} · SSE ${sse} · Tone ${tone}`;
}

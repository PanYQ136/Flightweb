/**
 * 画质设置的 localStorage 适配层。写入失败（隐私模式/磁盘满）时静默，
 * 内存中的 controller 状态仍然生效。
 */
import {
  QUALITY_SETTINGS_VERSION,
  QUALITY_STORAGE_KEY,
  QUALITY_SETTING_ROWS,
  normalizeQualitySettings,
} from './schema.js';

function storageOf(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function readQualityPayload(storage) {
  const target = storageOf(storage);
  if (!target) return null;
  try {
    const raw = target.getItem(QUALITY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed.version === QUALITY_SETTINGS_VERSION ? parsed : null;
  } catch {
    return null;
  }
}

export function loadQualitySettings({ profile = {}, storage } = {}) {
  const payload = readQualityPayload(storage);
  return normalizeQualitySettings(payload?.settings, profile);
}

export function isQualityCustomized({ storage, profile = {} } = {}) {
  const payload = readQualityPayload(storage);
  if (!payload) return false;
  const current = normalizeQualitySettings(payload.settings, profile);
  const defaults = normalizeQualitySettings(null, profile);
  return QUALITY_SETTING_ROWS.some(
    (row) => current[row.key] !== defaults[row.key],
  );
}

export function saveQualitySettings(settings, { storage, profile } = {}) {
  const target = storageOf(storage);
  if (!target) return false;
  try {
    target.setItem(
      QUALITY_STORAGE_KEY,
      JSON.stringify({
        version: QUALITY_SETTINGS_VERSION,
        settings: normalizeQualitySettings(settings, profile),
        savedAt: new Date().toISOString(),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

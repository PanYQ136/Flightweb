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

/**
 * The pre-sun-clock build shipped all three lighting switches off by default.
 * Treat that exact triple as "old default" and let the new defaults take over;
 * a user who changed any one of them keeps their explicit combination.
 */
function migrateLegacyLighting(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  if (
    settings.shadowsEnabled !== false ||
    settings.terrainLighting !== false ||
    settings.sunLighting !== false
  ) {
    return settings;
  }
  const next = { ...settings };
  delete next.shadowsEnabled;
  delete next.terrainLighting;
  delete next.sunLighting;
  delete next.sunTimeMode;
  delete next.sunTime;
  return next;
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
  return normalizeQualitySettings(
    migrateLegacyLighting(payload?.settings),
    profile,
  );
}

export function isQualityCustomized({ storage, profile = {} } = {}) {
  const payload = readQualityPayload(storage);
  if (!payload) return false;
  const current = normalizeQualitySettings(
    migrateLegacyLighting(payload.settings),
    profile,
  );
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

// Which locale the page runs in: ?lang= → stored choice → boot default
// (zh-CN, R2 裁决). Browser languages are deliberately ignored at boot so the
// first frame is deterministic; only shipped locales are ever selected.

/** Durable preference key. Matches the repo convention gev:<name>:v1. */
export const LOCALE_STORAGE_KEY = 'gev:locale:v1';

/** Source language and t() fallback for missing keys. */
export const DEFAULT_LOCALE = 'en';

/** R2：新访客首屏默认简体中文；?lang= 与 localStorage 优先级更高。 */
export const BOOT_LOCALE = 'zh-CN';

/** Shipped locales; order does not matter. 2026-11-27：只保留中文与英文。 */
export const LOCALES = Object.freeze(['en', 'zh-CN']);

/** Each locale named in its own language, for the selector. */
export const LOCALE_NAMES = Object.freeze({
  en: 'English',
  'zh-CN': '中文（简体）',
});

/** Right-to-left locales. 当前无 RTL 语言，保留接口避免调用方分叉。 */
const RTL_LOCALES = Object.freeze([]);

/** Whether a shipped locale reads right to left. */
export function isRtlLocale(locale) {
  return RTL_LOCALES.includes(normalizeLocale(locale));
}

/**
 * Tags for Intl formatters where the locale code alone is not enough.
 * 当前无需特判；保留映射以便将来新增语言。
 */
const INTL_TAGS = Object.freeze({});

/** The tag to hand Intl.NumberFormat, DateTimeFormat and the like. */
export function intlLocale(locale) {
  return INTL_TAGS[locale] ?? locale;
}

/**
 * Map any language tag to a shipped locale: 'zh', 'zh-CN', 'zh-Hans-SG',
 * 'zh-Hant', 'zh-TW', 'zh-HK' and 'zh-MO' → 'zh-CN'；'en-US' → 'en'。
 * 未收录的语言一律返回 null（调用方回退到默认语言）。
 * @returns {string|null}
 */
export function normalizeLocale(candidate) {
  if (typeof candidate !== 'string') return null;
  const [primary] = candidate.trim().toLowerCase().split(/[-_]/);
  if (primary === 'zh') return 'zh-CN';
  return LOCALES.includes(primary) ? primary : null;
}

function queryLocale(location) {
  try {
    return normalizeLocale(new URLSearchParams(location?.search).get('lang'));
  } catch {
    return null;
  }
}

function readStoredLocale(storage) {
  try {
    const store = storage !== undefined ? storage : globalThis.localStorage;
    return normalizeLocale(store?.getItem?.(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Store the choice; false when storage is unavailable. */
export function writeStoredLocale(locale, storage) {
  const normalized = normalizeLocale(locale) || DEFAULT_LOCALE;
  try {
    const store = storage !== undefined ? storage : globalThis.localStorage;
    if (typeof store?.setItem !== 'function') return false;
    store.setItem(LOCALE_STORAGE_KEY, normalized);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the boot locale. Every input is injectable for tests. */
export function resolveLocale({
  location = globalThis.location,
  storage,
  languages = globalThis.navigator?.languages,
} = {}) {
  const fromQuery = queryLocale(location);
  if (fromQuery) return fromQuery;
  const stored = readStoredLocale(storage);
  if (stored) return stored;
  for (const candidate of Array.isArray(languages) ? languages : []) {
    const normalized = normalizeLocale(candidate);
    if (normalized) return normalized;
  }
  return BOOT_LOCALE;
}

/** Set <html lang> and <html dir>. */
export function applyDocumentLanguage(doc, locale = DEFAULT_LOCALE) {
  const root = doc?.documentElement;
  if (!root) return false;
  const normalized = normalizeLocale(locale) || DEFAULT_LOCALE;
  root.lang = normalized;
  root.dir = RTL_LOCALES.includes(normalized) ? 'rtl' : 'ltr';
  return true;
}

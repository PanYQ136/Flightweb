// Lazy per-locale catalogs.
//
// The entry chunk carries no translated strings: each locale is one JSON file
// imported on demand, so the page fetches only the locale it actually shows.
// English is the source language and needs no catalog, so a default page makes
// zero locale requests.
//
// t() and getCatalog() stay synchronous and fall back to English until the
// catalog is in memory; the boot path awaits preloadLocale() before the scene
// modules import, and a locale switch awaits it before it notifies listeners.
import { DEFAULT_LOCALE, normalizeLocale } from './locale.js';

/** One code-split import per shipped non-English locale. 2026-11-27：仅中文。 */
const LOADERS = Object.freeze({
  'zh-CN': () => import('./locales/zh-CN.json'),
});

/** Loaded catalogs, keyed by normalized locale. */
const loaded = new Map();

/** In-flight requests, so two callers share one import. */
const pending = new Map();

/**
 * The already-loaded catalog for a locale; null for English, unknown codes and
 * catalogs that have not been loaded yet.
 * @param {string} locale
 * @returns {object|null}
 */
export function getLoadedCatalog(locale) {
  const code = normalizeLocale(locale) || DEFAULT_LOCALE;
  return loaded.get(code) ?? null;
}

/**
 * Load the catalog for a locale, once. English and unknown codes resolve to
 * null without a request.
 * @param {string} locale
 * @returns {Promise<object|null>}
 */
export function loadCatalog(locale) {
  const code = normalizeLocale(locale) || DEFAULT_LOCALE;
  const loader = LOADERS[code];
  if (!loader) return Promise.resolve(null);
  const cached = loaded.get(code);
  if (cached) return Promise.resolve(cached);
  const inflight = pending.get(code);
  if (inflight) return inflight;
  const request = loader().then(
    (module) => {
      const catalog = module.default ?? module;
      loaded.set(code, catalog);
      pending.delete(code);
      return catalog;
    },
    (error) => {
      pending.delete(code);
      console.error(`[i18n] failed to load the ${code} catalog`, error);
      return null;
    },
  );
  pending.set(code, request);
  return request;
}

/**
 * Load the catalog a page is about to show, before anything translates.
 * @param {string} locale
 * @returns {Promise<object|null>} The catalog, or null when none is needed.
 */
export function preloadLocale(locale) {
  return loadCatalog(locale);
}

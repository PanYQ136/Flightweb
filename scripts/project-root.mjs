import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve the repository root for a module living one directory below it.
 *
 * Tools under `tools/` and scripts under `scripts/` both resolve to the repo
 * root by walking up a single level, so the default works without any env
 * setup. `FLIGHT_WEB_PROJECT_ROOT` overrides it for out-of-tree invocations
 * (checked-out tool dirs, CI workspaces mounted elsewhere).
 *
 * @param {string|URL} moduleUrl - Caller's `import.meta.url`.
 * @param {Record<string, string|undefined>} [environment] - Env source.
 * @returns {string} Absolute project root path.
 */
export function projectRoot(moduleUrl, environment = process.env) {
  const override = String(environment.FLIGHT_WEB_PROJECT_ROOT ?? '').trim();
  if (override) return path.resolve(override);
  // `import.meta.url` arrives as a *string*, so `instanceof URL` is always
  // false and the file URL would reach `path.dirname()` verbatim — resolving to
  // `file:\D:\...` and putting the root one level above the drive. Decide on the
  // protocol instead, and treat anything without one as a plain local path.
  const raw = typeof moduleUrl === 'string' ? moduleUrl : String(moduleUrl);
  const modulePath = raw.startsWith('file:') ? fileURLToPath(raw) : raw;
  return path.resolve(path.dirname(modulePath), '..');
}

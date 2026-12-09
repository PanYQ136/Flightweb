/**
 * Resolve the Google Maps server-side API key used by the imagery tools.
 *
 * `.env` loading is handled by the tools themselves; this helper only picks the
 * first non-empty key out of the environment / parsed dotenv object.
 *
 * @param {Record<string, string|undefined>} [environment] - Primary source.
 * @param {Record<string, string|undefined>} [defaults] - Fallback source.
 * @returns {string} API key, or an empty string when unset.
 */
export function resolveGoogleServerKey(environment = {}, defaults = {}) {
  const value = (name) =>
    String(environment[name] ?? defaults[name] ?? '').trim();
  return value('GOOGLE_MAPS_SERVER_API_KEY') || value('GOOGLE_MAPS_API_KEY');
}

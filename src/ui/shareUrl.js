/**
 * Whitelist-based share URL builder (R4-02).
 *
 * An earlier version started from `new URL(location.href)` and only edited the
 * one key it cared about. That leaked stale `sel`/`replay`/`hours`, debug
 * params like `verify`/`cb`, hashes, and — after switching sources through
 * #source-chip — the old `demo=1` mode into links for live aircraft. Build the
 * query from scratch with only the keys this share target needs.
 *
 * @param {string} baseHref Current page href (origin + pathname are kept).
 * @param {{mode?: 'live'|'demo'|string, sel?: string|null, replay?: string|null, hours?: number|string|null}} target
 * @returns {string}
 */
export function buildShareUrl(baseHref, target = {}) {
  let url;
  try {
    url = new URL(String(baseHref || ''));
  } catch {
    url = new URL('http://localhost/');
  }
  url.search = '';
  url.hash = '';
  if (target.mode === 'demo') url.searchParams.set('demo', '1');
  if (target.replay) {
    url.searchParams.set('replay', String(target.replay));
    if (target.hours != null && target.hours !== '')
      url.searchParams.set('hours', String(target.hours));
  } else if (target.sel) {
    url.searchParams.set('sel', String(target.sel));
  }
  return url.toString();
}

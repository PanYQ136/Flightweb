/**
 * HTTP content-negotiation helpers for precompressed static assets.
 *
 * Kept dependency-free and pure so unit tests can exercise q-values without
 * spawning the server. `pickEncoding` only selects a coding; callers still
 * need a matching sidecar or must fall back to identity / streaming gzip.
 */

export function parseAcceptEncoding(header) {
  const parsed = new Map();
  for (const entry of String(header || '').split(',')) {
    const [rawName, ...params] = entry.split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const eq = param.indexOf('=');
      if (eq < 0) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== 'q') continue;
      const value = Number(param.slice(eq + 1).trim());
      q = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    }
    const previous = parsed.get(name);
    // Duplicate coding tokens: keep the highest valid q-value.
    if (previous === undefined || q > previous) parsed.set(name, q);
  }
  return parsed;
}

/**
 * Select br -> gzip -> identity using RFC 9110 q-values.
 *
 * Browsers omit identity from `Accept-Encoding: gzip, deflate, br`; in that
 * case compressed codings are preferred as long as they are acceptable. If a
 * client explicitly ranks identity higher (identity;q=1, br;q=0.5), identity
 * wins. `br;q=0` / `gzip;q=0` / `*;q=0` disable the corresponding coding.
 */
export function pickEncoding(
  header,
  { allowBr = true, allowGzip = true } = {},
) {
  if (!header || !String(header).trim()) return 'identity';
  const parsed = parseAcceptEncoding(header);
  const wildcard = parsed.has('*') ? parsed.get('*') : 0;
  const qFor = (name) =>
    parsed.has(name) ? parsed.get(name) : wildcard > 0 ? wildcard : 0;
  const brQ = allowBr ? qFor('br') : 0;
  const gzipQ = allowGzip ? qFor('gzip') : 0;
  const explicitIdentity = parsed.has('identity');
  const identityQ = explicitIdentity
    ? parsed.get('identity')
    : parsed.has('*')
      ? parsed.get('*')
      : 1;
  const bestCompressed = Math.max(brQ, gzipQ);

  if (explicitIdentity) {
    if (bestCompressed > 0 && bestCompressed >= identityQ) {
      return brQ >= gzipQ && brQ > 0 ? 'br' : 'gzip';
    }
    return 'identity';
  }
  if (brQ > 0 && gzipQ > 0) return brQ >= gzipQ ? 'br' : 'gzip';
  if (brQ > 0) return 'br';
  if (gzipQ > 0) return 'gzip';
  return 'identity';
}

/** Match an If-None-Match value (comma list or '*') against one weak ETag. */
export function isEtagHit(ifNoneMatch, etag) {
  const value = String(ifNoneMatch || '').trim();
  if (!value || !etag) return false;
  if (value === '*') return true;
  return value
    .split(',')
    .map((part) => part.trim())
    .includes(etag);
}

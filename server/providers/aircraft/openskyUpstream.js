/**
 * OpenSky upstream URL helpers.
 *
 * Vercel Serverless egress cannot open a TCP connection to OpenSky's origin
 * (194.209.200.34): every function region tested times out with
 * UND_ERR_CONNECT_TIMEOUT for both OAuth and anonymous endpoints. On Vercel we
 * therefore route only the OpenSky token + states requests through the
 * free Cloudflare Worker relay (deploy/opensky-proxy-worker.js). Local dev
 * keeps talking to OpenSky directly unless OPENSKY_PROXY_URL is set.
 */
export const OPENSKY_DIRECT_TOKEN_URL =
  'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
export const OPENSKY_DIRECT_STATES_URL =
  'https://opensky-network.org/api/states/all?extended=1';
export const OPENSKY_PROXY_DEFAULT_URL =
  'https://flightweb-opensky-proxy.yuq1an9-flightweb.workers.dev';
export const OPENSKY_PROXY_HEADER = 'x-flightweb-proxy';
export const OPENSKY_PROXY_HEADER_VALUE = 'flightweb-v1';

/** Return the relay base URL when proxying, or '' for a direct OpenSky fetch. */
export function openSkyProxyBase(env = process.env) {
  const explicit = String(env.OPENSKY_PROXY_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (explicit) return explicit;
  return env.VERCEL ? OPENSKY_PROXY_DEFAULT_URL : '';
}

/** Token endpoint URL (relayed on Vercel, direct locally by default). */
export function openSkyTokenUrl(env = process.env) {
  const base = openSkyProxyBase(env);
  return base ? `${base}/token` : OPENSKY_DIRECT_TOKEN_URL;
}

/**
 * Convert a direct OpenSky states/all URL (global or official bbox) to the
 * relay's `/states` URL. Unknown hosts/URLs are returned unchanged.
 */
export function openSkyStatesFetchUrl(directUrl, env = process.env) {
  const base = openSkyProxyBase(env);
  if (!base) return directUrl;
  try {
    const url = new URL(directUrl);
    if (
      url.hostname === 'opensky-network.org' &&
      url.pathname === '/api/states/all'
    ) {
      return `${base}/states${url.search}`;
    }
  } catch {
    // fall through to direct URL for malformed inputs
  }
  return directUrl;
}

/** True when a URL points at the configured relay rather than OpenSky. */
export function isOpenSkyRelayUrl(url, env = process.env) {
  const base = openSkyProxyBase(env);
  return !!base && String(url).startsWith(`${base}/`);
}

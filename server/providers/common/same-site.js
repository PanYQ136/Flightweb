import { admitSameSiteRequest } from '../../../src/localRequestGate.mjs';
import { resolveProxyTrust } from './proxy-trust.js';

/**
 * Cross-site request gate for cost-bearing and log endpoints. Feeds the
 * request to the pure, unit-tested `admitSameSiteRequest` and answers 403
 * itself when the request is refused. Returns true when it has already
 * responded (the caller returns); false when the handler should continue.
 * Refuses cross-site browser requests (foreign or opaque Origin, a
 * Sec-Fetch-Site other than same-origin/none, or reverse-proxy headers) while
 * keeping loopback non-browser tools and the HOST=0.0.0.0 LAN opt-in working.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {boolean} True when a 403 was sent.
 */
export function admitSameSite(req, res) {
  const verdict = admitSameSiteRequest({
    hostHeader: req.headers?.host,
    protocol: req.socket?.encrypted ? 'https:' : 'http:',
    origin: req.headers?.origin,
    secFetchSite: req.headers?.['sec-fetch-site'],
    proxyHeaders: req.headers || {},
  });
  if (verdict.ok) return false;
  res.statusCode = verdict.status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(
    req.method === 'HEAD'
      ? undefined
      : JSON.stringify({ error: verdict.error }),
  );
  return true;
}

/**
 * Gate for routes that spend a server-side key (天地图、天气 provider).
 *
 * Strict same-origin is the default: a browser request must not carry a
 * foreign Origin, an opaque Origin, a non-same-origin `Sec-Fetch-Site`, or
 * reverse-proxy forwarding headers. A loopback reverse proxy (the usual
 * Nginx/Cloudflare Tunnel deployment on this host) is trusted automatically:
 * its peer address cannot be reached from the LAN, and the keyless gate still
 * checks the browser's Origin/`Sec-Fetch-Site`. Operators running a remote
 * proxy list its exit IPs in `FLIGHTWEB_TRUST_PROXY` (comma-separated; the
 * legacy `TRUSTED_PROXY` name still works). A boolean `1` no longer trusts
 * arbitrary peers — that would let any direct client forge XFF.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {boolean} True when a 403 was sent.
 */
export function admitCostBearing(req, res) {
  const trust = resolveProxyTrust(req);
  if (trust.isLoopback || trust.trusted) {
    return admitSameSiteKeyless(req, res);
  }
  return admitSameSite(req, res);
}

/**
 * Wrap a middleware handler so cross-site requests are refused with 403
 * before the handler runs. Loopback tools and same-origin browser requests
 * pass straight through.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next?: Function) => unknown} handler
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next?: Function) => unknown}
 */
export function sameSiteGated(handler) {
  return (req, res, next) => {
    if (admitSameSite(req, res)) return undefined;
    return handler(req, res, next);
  };
}

/**
 * Proxy header values arrive client-controlled; read one only when it is a
 * single scheme token, never a comma-separated chain.
 * @param {import('node:http').IncomingMessage} req
 * @returns {'http:'|'https:'}
 */
function forwardedProtocol(req) {
  if (req.socket?.encrypted) return 'https:';
  const proto = String(req.headers?.['x-forwarded-proto'] || '')
    .trim()
    .toLowerCase();
  return proto === 'https' ? 'https:' : 'http:';
}

/**
 * Nginx usually forwards the public authority in `X-Forwarded-Host` while
 * keeping `Host` pointing at the upstream listener. Prefer a single
 * forwarded value; a comma-separated chain is left to the Host fallback so a
 * client cannot smuggle multiple authorities past the parser.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|undefined}
 */
function forwardedHost(req) {
  const raw = String(req.headers?.['x-forwarded-host'] || '').trim();
  if (raw && !raw.includes(',')) return raw;
  return req.headers?.host;
}

/**
 * Cross-site gate for keyless routes the map needs in order to render
 * (`/api/terrain/heights`, `/api/overpass`). It refuses the same cross-site browser shapes as
 * `admitSameSite` (a `Sec-Fetch-Site` other than same-origin/none, a foreign
 * or opaque `Origin`) but does not refuse reverse-proxy forwarding headers:
 * those protect credentials and spend, which a keyless route has neither of,
 * and refusing them would break rendering for an instance served behind the
 * reverse proxy the README documents. A single `X-Forwarded-Proto` supplies
 * the scheme an `Origin` is compared against, and a single
 * `X-Forwarded-Host` supplies the public authority when Nginx preserves the
 * upstream `Host` instead of `$host`. Those headers cannot be attached
 * to a cross-site browser request without a CORS preflight this server never
 * answers, and `Sec-Fetch-Site` is still enforced regardless.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {boolean} True when a 403 was sent.
 */
export function admitSameSiteKeyless(req, res) {
  const verdict = admitSameSiteRequest({
    hostHeader: forwardedHost(req),
    protocol: forwardedProtocol(req),
    origin: req.headers?.origin,
    secFetchSite: req.headers?.['sec-fetch-site'],
    proxyHeaders: {},
  });
  if (verdict.ok) return false;
  res.statusCode = verdict.status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(
    req.method === 'HEAD'
      ? undefined
      : JSON.stringify({ error: verdict.error }),
  );
  return true;
}

import {
  admitSameSiteRequest,
  isLocalHostAuthority,
} from '../../../src/localRequestGate.mjs';
import { resolveProxyTrust } from './proxy-trust.js';

function allowedProxyHosts() {
  return String(process.env.FLIGHTWEB_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.+$/, ''),
    )
    .filter((h) => h && !/[\s/?#@*]/.test(h) && !h.includes('://'));
}

const SAME_SITE_VARY = [
  'Host',
  'X-Forwarded-Host',
  'X-Forwarded-Proto',
  'Origin',
  'Sec-Fetch-Site',
];

/** Keep every host/origin variant out of shared proxy caches. */
function appendVary(res) {
  const existing = String(res.getHeader?.('Vary') || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  for (const field of SAME_SITE_VARY) {
    if (!existing.some((v) => v.toLowerCase() === field.toLowerCase())) {
      existing.push(field);
    }
  }
  res.setHeader?.('Vary', existing.join(', '));
}

/**
 * When FLIGHTWEB_ALLOWED_HOSTS explicitly names the Origin host, accept that
 * public Origin even if the operator rewrote Host to the local upstream and
 * forgot X-Forwarded-Host. Only a single Scheme://Host[:port] Origin with no
 * credentials/path/query qualifies; unrelated Origins still fail the exact
 * same-origin comparison below.
 * @param {string|undefined} origin
 * @param {string[]} allowed
 * @returns {string|null} Origin's authority (`host[:port]`)
 */
function allowedOriginAuthority(origin, allowed) {
  if (!origin || origin === 'null' || !allowed.length) return null;
  try {
    const parsed = new URL(String(origin));
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    const hostname = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
    return allowed.includes(hostname) ? parsed.host : null;
  } catch {
    return null;
  }
}

function originAuthority(rawOrigin) {
  try {
    const parsed = new URL(String(rawOrigin));
    return { host: parsed.host, protocol: parsed.protocol };
  } catch {
    return null;
  }
}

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
  appendVary(res);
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
 * Hostname of a single `host[:port]` authority, or null when it is malformed
 * (whitespace, comma chain, userinfo, path, query, hash, bad port).
 * @param {string|undefined} authority
 * @returns {string|null}
 */
function authorityHostname(authority) {
  const raw = String(authority || '')
    .trim()
    .toLowerCase();
  if (!raw || /[\s/?#@,]/.test(raw)) return null;
  try {
    return new URL(`http://${raw}`).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
  } catch {
    return null;
  }
}

/**
 * X-Forwarded-Host is client-controlled unless an upstream proxy overwrites it.
 * Trust it only when it is a single authority whose hostname is explicitly
 * listed in FLIGHTWEB_ALLOWED_HOSTS; otherwise it must not be able to replace
 * the upstream Host used for the same-origin comparison.
 * @param {string|undefined} raw
 * @param {string[]} allowed
 * @returns {string|null}
 */
function trustedForwardedHost(raw, allowed) {
  const value = String(raw || '')
    .trim()
    .toLowerCase();
  if (!value || !allowed.length) return null;
  const hostname = authorityHostname(value);
  if (!hostname || !allowed.includes(hostname)) return null;
  try {
    return new URL(`http://${value}`).host;
  } catch {
    return null;
  }
}

/**
 * Proxy header values arrive client-controlled; read one only when it is a
 * single scheme token, never a comma-separated chain. Callers only consult
 * this after the authority has been trusted (allowlisted public host or
 * peer-encrypted socket).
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
  appendVary(res);
  const allowedHosts = allowedProxyHosts();
  // DNS-rebinding guard: a hostile public hostname resolving to 127.0.0.1
  // reaches this server with `Host: evil.example` and a matching Origin, which
  // the origin equality check alone cannot refuse. Direct requests must name
  // a loopback/LAN authority; public reverse-proxy hostnames are opted in via
  // FLIGHTWEB_ALLOWED_HOSTS (or by preserving the local upstream Host header).
  if (!isLocalHostAuthority(req.headers?.host, allowedHosts)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(
      req.method === 'HEAD'
        ? undefined
        : JSON.stringify({
            error:
              'Host is not allowed; set FLIGHTWEB_ALLOWED_HOSTS for a public proxy hostname',
          }),
    );
    return true;
  }
  const rawForwardedHost = String(
    req.headers?.['x-forwarded-host'] || '',
  ).trim();
  let hostHeader = req.headers?.host;
  let protocol = req.socket?.encrypted ? 'https:' : 'http:';
  if (rawForwardedHost) {
    // R4-01：X-Forwarded-Host 只有命中 FLIGHTWEB_ALLOWED_HOSTS 才可替代上游
    // Host；未配置白名单或遇到链/非法值一律拒绝，不能借转发头把任意公网
    // Origin 伪装成同源。
    const forwarded = trustedForwardedHost(rawForwardedHost, allowedHosts);
    if (!forwarded) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(
        req.method === 'HEAD'
          ? undefined
          : JSON.stringify({
              error:
                'X-Forwarded-Host is not allowed; list its hostname in FLIGHTWEB_ALLOWED_HOSTS',
            }),
      );
      return true;
    }
    hostHeader = forwarded;
    protocol = forwardedProtocol(req);
  } else {
    // Upstream Host rewritten to loopback without X-Forwarded-Host: an Origin
    // matching an explicit allowlist host is still same-site. If the upstream
    // Host itself is an allowlisted public host, honour X-Forwarded-Proto so
    // https Origins compare correctly. A local Host never trusts XFP.
    const originHost = allowedOriginAuthority(
      req.headers?.origin,
      allowedHosts,
    );
    const parsedOrigin = originAuthority(req.headers?.origin);
    if (originHost && parsedOrigin) {
      hostHeader = originHost;
      protocol = parsedOrigin.protocol;
    } else if (
      allowedHosts.includes(authorityHostname(req.headers?.host) || '')
    ) {
      protocol = forwardedProtocol(req);
    }
  }
  const verdict = admitSameSiteRequest({
    hostHeader,
    protocol,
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

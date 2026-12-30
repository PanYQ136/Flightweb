/**
 * OpenSky upstream relay helpers.
 *
 * Vercel Serverless egress and Cloudflare Workers egress cannot open a TCP
 * connection to OpenSky's origin (194.209.200.34): every tested function
 * region times out with UND_ERR_CONNECT_TIMEOUT for OAuth, anonymous and
 * edge-runtime requests. GitHub Actions public runners can reach it
 * (200/~1.1 s, ~6.4k global states), so on Vercel we read the OpenSky global
 * snapshot that scripts/opensky-snapshot-relay.mjs refreshes into Cloudflare
 * D1 and expose through deploy/opensky-proxy-worker.js. Local dev keeps talking
 * to OpenSky directly unless OPENSKY_PROXY_URL is set.
 */
import https from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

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

/** Cached OpenSky global snapshot URL on the relay, or '' for direct mode. */
export function openSkySnapshotUrl(env = process.env) {
  const base = openSkyProxyBase(env);
  return base ? `${base}/snapshot` : '';
}

/** True when OpenSky global snapshots should come from the relay cache. */
export function openSkySnapshotRelayEnabled(env = process.env) {
  return !!openSkySnapshotUrl(env);
}

/**
 * Fetch the relay URL through node:https with an explicit IPv4 socket.
 *
 * Vercel's undici `fetch` stalls for the full 10 s connect timeout on
 * *.workers.dev even though a plain HTTPS request with family:4 connects in
 * ~60 ms; this wrapper buffers the relay response into a standard Response so
 * existing capped readers and status/header handling keep working unchanged.
 * Only relay URLs are accepted; all other hosts stay on the normal fetch path.
 */
export async function fetchOpenSkyRelay(url, options = {}) {
  const relayBase = openSkyProxyBase();
  const relayHost = new URL(relayBase || OPENSKY_PROXY_DEFAULT_URL).hostname;
  const target = new URL(url);
  if (target.hostname !== relayHost) {
    throw new Error(`Refusing non-relay OpenSky fetch: ${target.hostname}`);
  }
  const method = options.method || 'GET';
  const headers = { ...(options.headers || {}) };
  headers[OPENSKY_PROXY_HEADER] = OPENSKY_PROXY_HEADER_VALUE;
  const body =
    typeof options.body === 'string'
      ? Buffer.from(options.body)
      : Buffer.isBuffer(options.body)
        ? options.body
        : null;
  if (body) headers['content-length'] = String(body.length);

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const req = https.request(
      {
        hostname: target.hostname,
        port: 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        family: 4,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', (error) => done(reject, error));
        res.on('end', () => {
          try {
            let payload = Buffer.concat(chunks);
            const encoding = String(res.headers['content-encoding'] || '')
              .trim()
              .toLowerCase();
            if (encoding === 'gzip') payload = gunzipSync(payload);
            else if (encoding === 'br') payload = brotliDecompressSync(payload);
            else if (encoding === 'deflate') payload = inflateSync(payload);
            const responseHeaders = new globalThis.Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (name === 'content-encoding' || name === 'content-length')
                continue;
              if (Array.isArray(value)) {
                for (const item of value) responseHeaders.append(name, item);
              } else if (value != null) {
                responseHeaders.set(name, value);
              }
            }
            responseHeaders.set('content-length', String(payload.length));
            done(
              resolve,
              new globalThis.Response(payload, {
                status: res.statusCode || 502,
                headers: responseHeaders,
              }),
            );
          } catch (error) {
            done(reject, error);
          }
        });
      },
    );
    const onAbort = () => {
      const reason =
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error('OpenSky relay request aborted');
      req.destroy(reason);
      done(reject, reason);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (error) => done(reject, error));
    if (body) req.write(body);
    req.end();
  });
}

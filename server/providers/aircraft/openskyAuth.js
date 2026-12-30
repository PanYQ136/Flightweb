/**
 * OpenSky auth: credentials file/env parsing, OAuth client_credentials token
 * refresh/coalescing, auth mode normalization and one-time warnings.
 */
import fs from 'node:fs';
import os from 'node:os';
import { readResponseJsonCapped } from '../common/http.js';
import { OPENSKY_TOKEN_TIMEOUT_MS } from '../common/timeouts.js';
import {
  OPENSKY_PROXY_HEADER,
  OPENSKY_PROXY_HEADER_VALUE,
  fetchOpenSkyRelay,
  isOpenSkyRelayUrl,
  openSkyTokenUrl,
} from './openskyUpstream.js';

/** @type {string|null} Current OAuth2 bearer token. */
let _openskyToken = null;
/** @type {number} Epoch-ms when the current token expires. */
let _openskyTokenExpiry = 0;
/** @type {Promise<string|null>|null} In-flight token refresh promise (coalesces concurrent callers). */
let _openskyTokenPromise = null;
/** @type {boolean} Guards duplicate auth-failure warnings in logs. */
let _openskyAuthWarned = false;
/** One warning per process when OPENSKY_CREDENTIALS_FILE cannot be read. */
let _openskyCredentialsFileWarned = false;
/** One warning per process when OPENSKY_AUTH_MODE=basic is requested. */
let _openskyBasicRetiredWarned = false;
/** @type {boolean} Guards duplicate invalid-auth-mode warnings. */
let _openskyAuthModeWarned = false;
/** Default auth mode when OPENSKY_AUTH_MODE env is unset. */
export const OPENSKY_AUTH_MODE_DEFAULT = 'oauth';
/** Set of valid OPENSKY_AUTH_MODE values. */
const OPENSKY_AUTH_MODE_SET = new Set(['basic', 'oauth', 'auto', 'anon']);

/**
 * The OpenSky API client for OAuth: OPENSKY_CLIENT_ID and
 * OPENSKY_CLIENT_SECRET, or else the credentials.json that OpenSky's account
 * page downloads, named by OPENSKY_CREDENTIALS_FILE ("~" is the home
 * directory). The file is read on each token refresh, so a replaced file is
 * picked up without a restart.
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {(path: string) => string} [readFile]
 * @returns {{ clientId: string, clientSecret: string } | null}
 */
export function openSkyClientCredentials(
  env = process.env,
  readFile = (path) => fs.readFileSync(path, 'utf8'),
) {
  const clientId = String(env.OPENSKY_CLIENT_ID || '').trim();
  const clientSecret = String(env.OPENSKY_CLIENT_SECRET || '').trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  const file = String(env.OPENSKY_CREDENTIALS_FILE || '').trim();
  if (!file) return null;
  const path = file.replace(/^~(?=$|[\\/])/, os.homedir());
  let raw;
  try {
    raw = JSON.parse(readFile(path));
  } catch {
    if (!_openskyCredentialsFileWarned) {
      console.warn(
        '[OpenSky] OPENSKY_CREDENTIALS_FILE could not be read or parsed as JSON.',
      );
      _openskyCredentialsFileWarned = true;
    }
    return null;
  }
  const fileId = String(raw?.clientId ?? raw?.client_id ?? '').trim();
  const fileSecret = String(
    raw?.clientSecret ?? raw?.client_secret ?? '',
  ).trim();
  return fileId && fileSecret
    ? { clientId: fileId, clientSecret: fileSecret }
    : null;
}

/**
 * Obtain a valid OpenSky OAuth2 bearer token, refreshing if needed.
 *
 * Uses the client_credentials grant against the OpenSky Keycloak realm.
 * Concurrent callers share a single in-flight refresh promise so only
 * one token request is issued at a time.
 *
 * @returns {Promise<string|null>} Bearer token string, or null if unavailable.
 */
export async function getOpenSkyToken(options = {}) {
  // P1-5：调用方可传入自己的预算 signal（如 tracks 的 8s 契约），token 往返
  // 不再独立烧 15s；共享刷新 promise 不被单个调用方的 abort 污染。
  const callerSignal = options.signal;
  const withCallerBudget = (job) => {
    if (!callerSignal) return job;
    return new Promise((resolve, reject) => {
      const onAbort = () =>
        reject(callerSignal.reason ?? new Error('token budget aborted'));
      if (callerSignal.aborted) return onAbort();
      callerSignal.addEventListener('abort', onAbort, { once: true });
      job.then(
        (v) => {
          callerSignal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        (e) => {
          callerSignal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  };
  const now = Date.now();
  // Return cached token if still valid (with 60 s safety margin)
  if (_openskyToken && now < _openskyTokenExpiry - 60000) return _openskyToken;

  // Coalesce concurrent refresh requests — if a refresh is already in-flight,
  // return the same promise instead of issuing a duplicate token request
  if (_openskyTokenPromise) return withCallerBudget(_openskyTokenPromise);

  const credentials = openSkyClientCredentials();
  if (!credentials) return null;
  const { clientId, clientSecret } = credentials;

  // Wrap the async token fetch in a shared promise stored in _openskyTokenPromise
  const TOKEN_MAX_BYTES = 64 * 1024;
  _openskyTokenPromise = (async () => {
    try {
      const tokenUrl = openSkyTokenUrl();
      const relayed = isOpenSkyRelayUrl(tokenUrl);
      const requestHeaders = {
        'Content-Type': 'application/x-www-form-urlencoded',
      };
      if (relayed)
        requestHeaders[OPENSKY_PROXY_HEADER] = OPENSKY_PROXY_HEADER_VALUE;
      const requestBody = `grant_type=client_credentials&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}`;

      // One retry for transient transport failures (the relay itself is
      // idempotent and OpenSky token issuance is safe to repeat). Each
      // attempt gets its own 15 s budget so one aborted fetch cannot poison
      // the retry's signal.
      let res = null;
      let data = null;
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const signal = AbortSignal.timeout(OPENSKY_TOKEN_TIMEOUT_MS);
          const request = {
            method: 'POST',
            headers: requestHeaders,
            signal,
            body: requestBody,
          };
          res = relayed
            ? await fetchOpenSkyRelay(tokenUrl, request)
            : await fetch(tokenUrl, request);
          try {
            data = await readResponseJsonCapped(res, TOKEN_MAX_BYTES, signal);
          } catch {
            data = null;
          }
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          res = null;
          data = null;
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
      }
      if (lastError) throw lastError;

      const accessToken = data?.access_token;
      const expiresIn = Number(data?.expires_in);
      if (!res?.ok || !accessToken) {
        if (!_openskyAuthWarned) {
          const detail =
            data?.error_description || data?.error || `HTTP ${res.status}`;
          console.warn('[OpenSky] OAuth client_credentials failed:', detail);
          _openskyAuthWarned = true;
        }
        _openskyToken = null;
        _openskyTokenExpiry = 0;
        return null;
      }

      _openskyToken = accessToken;
      // Default to 1800 s (30 min) if expires_in is missing or non-finite
      _openskyTokenExpiry =
        Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 1800) * 1000;
      console.log(
        '[OpenSky] OAuth token refreshed, expires in',
        Number.isFinite(expiresIn) ? expiresIn : 1800,
        's',
      );
      _openskyAuthWarned = false;
      return _openskyToken;
    } catch (err) {
      if (!_openskyAuthWarned) {
        console.warn(
          '[OpenSky] OAuth token request failed:',
          err?.message || String(err),
        );
        _openskyAuthWarned = true;
      }
      _openskyToken = null;
      _openskyTokenExpiry = 0;
      return null;
    } finally {
      // Clear the shared promise so the next caller can start a fresh refresh
      _openskyTokenPromise = null;
    }
  })();

  return withCallerBudget(_openskyTokenPromise);
}

/**
 * Validate and normalize the OPENSKY_AUTH_MODE env value.
 *
 * @param {string} value - Raw env value (e.g. 'basic', 'oauth', 'auto', 'anon').
 * @returns {string} One of the valid mode strings, or the default ('oauth').
 */
export function normalizeOpenSkyAuthMode(value) {
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  if (!raw) return OPENSKY_AUTH_MODE_DEFAULT;
  if (OPENSKY_AUTH_MODE_SET.has(raw)) return raw;
  if (!_openskyAuthModeWarned) {
    console.warn(
      `[OpenSky] Invalid OPENSKY_AUTH_MODE="${raw}", defaulting to "${OPENSKY_AUTH_MODE_DEFAULT}"`,
    );
    _openskyAuthModeWarned = true;
  }
  return OPENSKY_AUTH_MODE_DEFAULT;
}

/** Warn once that OPENSKY_AUTH_MODE=basic is retired (OpenSky stopped Basic auth). */
export function warnOpenSkyBasicRetiredOnce() {
  if (_openskyBasicRetiredWarned) return;
  console.warn(
    '[OpenSky] OPENSKY_AUTH_MODE=basic: OpenSky retired username/password sign-in on 2026-03-18, so flights load anonymously (rate-limited). Use OAuth client credentials: OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET, or OPENSKY_CREDENTIALS_FILE.',
  );
  _openskyBasicRetiredWarned = true;
}

/**
 * 飞常准（Variflight）代理插件 —— P0 骨架：底座、鉴权托管、限流、熔断与降级。
 *
 * 范围仅四类能力：
 *   /api/variflight/track          完整轨迹
 *   /api/variflight/ops            运行/取消风险 + 前序航班链
 *   /api/variflight/airport-board   机场大屏（独立面板消费）
 *   /api/variflight/cabin          舱内舒适度
 *
 * 不接入：个人行程、票价订单、空铁联运（未来最多留外部跳转链接，不进数据模型）。
 *
 * 红线（与方案确认文档一致，落地位置见注释）：
 *   - 服务端只做按需查询，禁止后台全量机队扫描；前端触发闸门在 enrichment
 *     队列/详情卡/机场面板侧，provider 本身不发起任何轮询。
 *   - 密钥只从服务端 env 读取（VARIFLIGHT_MCP_URL / VARIFLIGHT_MCP_TOKEN），
 *     不使用 VITE_ 前缀，响应与日志绝不回传原始上游鉴权头。
 *   - 单位换算集中在服务端；本骨架只透传已归一化数据，前端消费 SI 单位。
 *   - 上游请求独立超时；失败走降级桩（{ ok:false, degraded:true }），不抛
 *     未捕获异常、不影响实时运动/姿态/航迹/帧率。
 *
 * 上游真实地址、鉴权方式与响应报文契约尚未定稿；线网调用被隔离在
 * `upstreamClient` 之后，契约明确后只需替换该适配层，路由与底座不变。
 */

import { URL } from 'node:url';
import { airlineFromCallsign } from '../../../src/domain/airlineRegistry.js';
import { greatCircleKm, isGeoPoint } from '../../../src/geo/distance.js';
import { createVariflightMcpClient } from './variflight-mcp.js';
import {
  projectAirportBoard,
  projectCabin,
  projectRotation,
  projectTrack,
} from './variflight-project.js';
import { createResponseCache } from '../common/response-cache.js';
import { sendJson } from '../common/http.js';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { reportSourceResult } from '../common/source-chain.js';
import {
  VARIFLIGHT_AIRPORT_BOARD_TIMEOUT_MS,
  VARIFLIGHT_BREAKER_COOLDOWN_MS,
  VARIFLIGHT_BREAKER_FAIL_THRESHOLD,
  VARIFLIGHT_CABIN_TIMEOUT_MS,
  VARIFLIGHT_OPS_TIMEOUT_MS,
  VARIFLIGHT_TRACK_TIMEOUT_MS,
} from '../common/timeouts.js';

const HEX6_RE = /^[0-9a-f]{6}$/i;
const CALLSIGN_RE = /^[A-Z0-9]{2,8}$/;
const AIRPORT_CODE_RE = /^[A-Z0-9]{3,4}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Per-client quota; Variflight is key-backed, so the guard stays modest. */
const RATE_PER_MIN = 30;

/**
 * Per-route freshness budgets. Positive entries live on the success TTL; a
 * reachable-but-empty result (adapter marker `empty: true` or an empty array)
 * uses the shorter negative TTL so a missing lookup can refresh sooner.
 * Track positive defaults to the airborne 60 s budget; the 24 h landed TTL is
 * applied later once flight status is known from the upstream payload.
 */
const CACHE_TTL_MS = Object.freeze({
  track: { positive: 60_000, negative: 30_000 },
  ops: { positive: 5 * 60_000, negative: 60_000 },
  'airport-board': { positive: 120_000, negative: 30_000 },
  cabin: { positive: 6 * 3600_000, negative: 5 * 60_000 },
});
const TRACK_LANDED_TTL_MS = 24 * 60 * 60 * 1000;
const TRACK_MISMATCH_RADIUS_KM = 100;

/**
 * Stable cache key: route plus sorted identifier fields, so callsign/icao order
 * in the query string cannot produce two entries for the same lookup.
 * @param {string} routeKey
 * @param {Record<string, unknown>} value
 * @returns {string}
 */
function cacheKey(routeKey, value) {
  const fields = Object.keys(value ?? {})
    .sort()
    .map((field) => `${field}=${value[field] ?? ''}`);
  return `${routeKey}:${fields.join('|')}`;
}

/** Beijing (UTC+8) calendar date, independent of the server's local timezone. */
function shanghaiDateString(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const part = (type) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/**
 * Fixed-shape projections never emit `{ empty: true }`, so detect a missing
 * lookup from the projected fields themselves. This matters most for cabin,
 * whose positive cache lives six hours.
 */
export function isEmptyProjection(routeKey, data) {
  if (Array.isArray(data)) return data.length === 0;
  if (data == null) return true;
  if (typeof data !== 'object') return false;
  if (data.empty === true) return true;
  if (routeKey === 'track') {
    return !(
      data.lines?.length ||
      data.flightFlow?.length ||
      data.status ||
      data.landedAt
    );
  }
  if (routeKey === 'ops') {
    return !(
      data.currentFlight ||
      data.aircraftNumber ||
      data.impact ||
      data.aircraftFlights?.length ||
      data.predecessorFlights?.length
    );
  }
  if (routeKey === 'cabin') {
    return !(
      data.flightService ||
      data.wifi != null ||
      data.meal != null ||
      data.aircraftType ||
      data.aircraftAge != null ||
      data.comfortScore != null ||
      data.seatInfo != null ||
      data.arrivalRemoteStandRate != null
    );
  }
  return false;
}

/**
 * Resolve server-side Variflight configuration. The primary URL/token or the
 * backup URL/key may enable the provider; neither configured leaves the routes
 * in a degraded stub without network work. The backup Aviation MCP supplies a
 * smaller tool set and remains secondary.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ enabled: boolean, baseUrl: string, token: string, backupUrl: string, backupKey: string, backupEnabled: boolean }}
 */
export function resolveVariflightConfig(env = process.env) {
  const baseUrl = String(env.VARIFLIGHT_MCP_URL || '').trim();
  const token = String(env.VARIFLIGHT_MCP_TOKEN || '').trim();
  const backupUrl = String(env.VARIFLIGHT_BACKUP_MCP_URL || '').trim();
  const backupKey = String(env.VARIFLIGHT_BACKUP_API_KEY || '').trim();
  const primaryEnabled = Boolean(baseUrl && token);
  const backupEnabled = Boolean(backupUrl && backupKey);
  return {
    enabled: primaryEnabled || backupEnabled,
    baseUrl,
    token,
    backupUrl,
    backupKey,
    backupEnabled,
  };
}

/**
 * Minimal circuit breaker: consecutive failures open the breaker for a cooldown
 * window; a success resets the failure count. State is kept in-process per plugin
 * instance; there is no persisted health record here.
 * @param {{ now?: () => number, threshold?: number, cooldownMs?: number }} [options]
 */
export function createVariflightBreaker({
  now = Date.now,
  threshold = VARIFLIGHT_BREAKER_FAIL_THRESHOLD,
  cooldownMs = VARIFLIGHT_BREAKER_COOLDOWN_MS,
} = {}) {
  let failures = 0;
  let openedAt = 0;

  const state = () => {
    const open = failures >= threshold && now() - openedAt < cooldownMs;
    const cooldownRemainingMs = open
      ? Math.max(0, cooldownMs - (now() - openedAt))
      : 0;
    return { open, failures, cooldownRemainingMs };
  };

  return {
    state,
    allow: () => !state().open,
    recordSuccess() {
      failures = 0;
      openedAt = 0;
    },
    recordFailure() {
      failures += 1;
      if (failures >= threshold) openedAt = now();
    },
  };
}

function normalizeOptionalAirportCode(value) {
  const code = String(value || '')
    .trim()
    .toUpperCase();
  if (code && !AIRPORT_CODE_RE.test(code)) return null;
  return code || null;
}

function optionalCoordinate(value, min, max) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max)
    return undefined;
  return number;
}

function normalizeIdentifier(params) {
  const icao24 = String(params.icao24 || '')
    .trim()
    .toLowerCase();
  const callsign = String(params.callsign || '')
    .trim()
    .toUpperCase();
  const fnum = String(params.fnum || '')
    .trim()
    .toUpperCase();
  if (icao24 && !HEX6_RE.test(icao24)) {
    return { ok: false, error: 'invalid icao24' };
  }
  if (callsign && !CALLSIGN_RE.test(callsign)) {
    return { ok: false, error: 'invalid callsign' };
  }
  if (fnum && !CALLSIGN_RE.test(fnum)) {
    return { ok: false, error: 'invalid flight number' };
  }
  if (!icao24 && !callsign && !fnum) {
    return { ok: false, error: 'icao24, callsign or flight number required' };
  }
  const date = String(params.date || '')
    .trim()
    .replace(/\//g, '-');
  if (date && !DATE_RE.test(date)) {
    return { ok: false, error: 'invalid date (YYYY-MM-DD)' };
  }
  const dep = normalizeOptionalAirportCode(params.dep);
  const arr = normalizeOptionalAirportCode(params.arr);
  if ((params.dep && !dep) || (params.arr && !arr)) {
    return { ok: false, error: 'invalid airport code' };
  }
  const lat = optionalCoordinate(params.lat, -90, 90);
  const lon = optionalCoordinate(params.lon, -180, 180);
  if (lat === undefined || lon === undefined) {
    return { ok: false, error: 'invalid position' };
  }
  return {
    ok: true,
    value: {
      icao24: icao24 || null,
      callsign: callsign || null,
      fnum: fnum || null,
      date: date || null,
      dep,
      arr,
      lat,
      lon,
    },
  };
}

/** Track detail lookup: aircraft identity plus optional route, date and ADS-B position. */
export function validateVariflightTrack(params) {
  return normalizeIdentifier(params);
}

/** Operations view (risk / prior-flight chain): aircraft identity + optional date. */
export function validateVariflightOps(params) {
  return normalizeIdentifier(params);
}

/** Airport board: three- or four-character airport code; out=0 departures, 1 arrivals. */
export function validateVariflightAirportBoard(params) {
  const code = String(params.code || '')
    .trim()
    .toUpperCase();
  if (!AIRPORT_CODE_RE.test(code))
    return { ok: false, error: 'invalid airport code' };
  const out = String(params.out || params.dir || '0');
  if (out !== '0' && out !== '1')
    return { ok: false, error: 'invalid board direction' };
  return { ok: true, value: { code, out } };
}

/** Cabin comfort labels: same aircraft identifier rule as the operations view. */
export function validateVariflightCabin(params) {
  return normalizeIdentifier(params);
}

const ROUTES = Object.freeze({
  track: {
    capability: 'variflight-track',
    timeoutMs: VARIFLIGHT_TRACK_TIMEOUT_MS,
    validate: validateVariflightTrack,
  },
  ops: {
    capability: 'variflight-ops',
    timeoutMs: VARIFLIGHT_OPS_TIMEOUT_MS,
    validate: validateVariflightOps,
  },
  'airport-board': {
    capability: 'variflight-board',
    timeoutMs: VARIFLIGHT_AIRPORT_BOARD_TIMEOUT_MS,
    validate: validateVariflightAirportBoard,
  },
  cabin: {
    capability: 'variflight-cabin',
    timeoutMs: VARIFLIGHT_CABIN_TIMEOUT_MS,
    validate: validateVariflightCabin,
  },
});

export function mappedFlightNumber(callsign) {
  if (!callsign) return null;
  const airline = airlineFromCallsign(callsign);
  if (!airline?.iata) return null;
  const icaoMatch = /^([A-Z]{3})(\d[A-Z0-9]*)$/.exec(callsign);
  if (icaoMatch) return `${airline.iata}${icaoMatch[2]}`;
  const iataMatch = /^([A-Z0-9]{2})(\d[A-Z0-9]*)$/.exec(callsign);
  if (iataMatch) return callsign;
  return null;
}

function flightToolArgs(value) {
  return {
    fnum: value.fnum ?? mappedFlightNumber(value.callsign) ?? '',
    dep: value.dep ?? '',
    arr: value.arr ?? '',
    date: value.date ?? '',
  };
}

const ROUTE_UPSTREAM = Object.freeze({
  track: {
    tool: 'getFlightTrackDetail',
    supportsBackup: false,
    args: (value) => ({ ...flightToolArgs(value), isFull: 1 }),
  },
  ops: {
    tool: 'getAircraftRotation',
    supportsBackup: false,
    args: flightToolArgs,
  },
  cabin: {
    tool: 'getFlightServiceProfile',
    supportsBackup: false,
    args: flightToolArgs,
  },
  'airport-board': {
    tool: 'getAirportFlightBoard',
    supportsBackup: false,
    args: (value) => ({ local: value.code, out: value.out }),
  },
});

const ROUTE_PROJECT = Object.freeze({
  track: projectTrack,
  ops: projectRotation,
  cabin: projectCabin,
  'airport-board': projectAirportBoard,
});

function trackGeoPoint(row) {
  if (!row || typeof row !== 'object') return null;
  const lat = Number(row.lat ?? row.latitude);
  const lon = Number(row.lon ?? row.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const point = { lat, lon };
  return isGeoPoint(point) ? point : null;
}

export function trackLandedCacheTtlMs(data) {
  const landed =
    /^(arrived|landed)$/i.test(String(data?.status ?? '')) && data?.landedAt;
  return landed ? TRACK_LANDED_TTL_MS : CACHE_TTL_MS.track.positive;
}

function trackMismatch(value, data) {
  const position = { lat: value.lat, lon: value.lon };
  if (!isGeoPoint(position)) return false;
  const lines = Array.isArray(data?.lines) ? data.lines : [];
  let nearestKm = Number.POSITIVE_INFINITY;
  for (const row of lines) {
    const point = trackGeoPoint(row);
    if (!point) continue;
    nearestKm = Math.min(nearestKm, greatCircleKm(position, point));
  }
  return Number.isFinite(nearestKm) && nearestKm > TRACK_MISMATCH_RADIUS_KM;
}

function parseQuery(req) {
  const url = new URL(String(req.url || '/'), 'http://localhost');
  const params = {};
  for (const [key, value] of url.searchParams) params[key] = value;
  return params;
}

function methodAllowed(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  res.writeHead(405, {
    Allow: 'GET, HEAD',
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end('Method Not Allowed');
  return false;
}

/**
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {() => number} [options.now]
 * @param {(routeKey: string, params: object, signal: AbortSignal) => Promise<unknown>} [options.upstreamClient]
 * @param {{ primary?: object|null, backup?: object|null }} [options.sourceClients]
 */
export function variflightProxies({
  env = process.env,
  now,
  upstreamClient,
  sourceClients,
} = {}) {
  const config = resolveVariflightConfig(env);
  const primaryConfigured = Boolean(config.baseUrl && config.token);
  const anyConfigured = primaryConfigured || config.backupEnabled;
  const fallbackBreaker = createVariflightBreaker({ now });
  const breakerStates = new Map();
  const breakerFor = (sourceName, routeKey) => {
    const key = `${sourceName}:${routeKey}`;
    if (!breakerStates.has(key)) {
      breakerStates.set(key, createVariflightBreaker({ now }));
    }
    return breakerStates.get(key);
  };
  const cache = createResponseCache({ now });
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: RATE_PER_MIN,
    globalMax: RATE_PER_MIN * 4,
  });

  const primaryClient =
    sourceClients?.primary ??
    (config.baseUrl && config.token
      ? createVariflightMcpClient({
          endpoint: config.baseUrl,
          auth: { type: 'bearer', value: config.token },
        })
      : null);
  const backupClient =
    sourceClients?.backup ??
    (config.backupEnabled
      ? createVariflightMcpClient({
          endpoint: config.backupUrl,
          auth: { type: 'api-key', value: config.backupKey },
        })
      : null);
  const upstreamSources = [
    primaryClient ? { name: 'primary', client: primaryClient } : null,
    backupClient ? { name: 'backup', client: backupClient } : null,
  ].filter(Boolean);
  /**
   * A missing tool or invalid arguments is a capability mismatch, not an outage;
   * it must not trip the source breaker.
   * @param {unknown} error
   */
  function isNonBreakerToolError(error) {
    return (
      (error &&
        typeof error === 'object' &&
        error.code === 'MCP_UNKNOWN_TOOL') ||
      /unknown tool/i.test(String(error?.message ?? ''))
    );
  }
  const dispatch = async (routeKey, value, signal) => {
    if (upstreamSources.length === 0) {
      throw new Error('variflight mcp not configured');
    }
    const mapping = ROUTE_UPSTREAM[routeKey];
    let lastError;
    let attempted = 0;
    for (const source of upstreamSources) {
      if (source.name === 'backup' && mapping.supportsBackup !== true) continue;
      const sourceBreaker = breakerFor(source.name, routeKey);
      if (!sourceBreaker.allow()) continue;
      attempted += 1;
      try {
        const result = await source.client.callTool(
          mapping.tool,
          mapping.args(value),
          signal,
        );
        sourceBreaker.recordSuccess();
        return result;
      } catch (error) {
        if (!isNonBreakerToolError(error)) sourceBreaker.recordFailure();
        lastError = error;
      }
    }
    if (!attempted) {
      const error = new Error('variflight circuit open');
      error.code = 'VARIFLIGHT_CIRCUIT_OPEN';
      throw error;
    }
    throw lastError ?? new Error('variflight mcp unavailable');
  };
  const client = upstreamClient ?? dispatch;

  function install(server) {
    server.middlewares.use('/api/variflight/health', (req, res) => {
      if (!methodAllowed(req, res)) return;
      if (admitSameSiteKeyless(req, res)) return;
      const sourceBreakers = (sourceName, configured) =>
        configured
          ? Object.fromEntries(
              Object.keys(ROUTES).map((routeKey) => [
                routeKey,
                breakerFor(sourceName, routeKey).state(),
              ]),
            )
          : null;
      sendJson(req, res, 200, {
        ok: true,
        configured: anyConfigured,
        backupEnabled: config.backupEnabled,
        breaker: fallbackBreaker.state(),
        breakers: {
          primary: sourceBreakers('primary', primaryConfigured),
          backup: sourceBreakers('backup', config.backupEnabled),
        },
        routes: Object.keys(ROUTES),
        now: now ? now() : Date.now(),
      });
    });

    for (const [routeKey, route] of Object.entries(ROUTES)) {
      server.middlewares.use(
        `/api/variflight/${routeKey}`,
        async (req, res) => {
          if (!methodAllowed(req, res)) return;
          if (admitSameSiteKeyless(req, res)) return;

          const validation = route.validate(parseQuery(req));
          if (!validation.ok) {
            return sendJson(req, res, 400, { error: validation.error });
          }
          // Only flight-identity routes take a date. The airport board's
          // validator has no date field, and injecting one changes its cache
          // key without changing the upstream request.
          if (routeKey !== 'airport-board' && validation.value.date == null) {
            validation.value.date = shanghaiDateString(
              now ? now() : Date.now(),
            );
          }

          if (!allow(clientNetworkKey(req))) {
            res.writeHead(429, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'Retry-After': '10',
            });
            res.end(
              req.method === 'HEAD'
                ? undefined
                : JSON.stringify({ error: 'Rate limit exceeded' }),
            );
            return;
          }

          if (!anyConfigured) {
            return sendJson(req, res, 200, {
              ok: false,
              degraded: true,
              reason: 'not-configured',
            });
          }

          const key = cacheKey(routeKey, validation.value);
          const cached = cache.get(key);
          if (cached) {
            return sendJson(req, res, 200, {
              ok: true,
              degraded: false,
              source: 'variflight',
              cached: true,
              data: cached.data,
            });
          }

          if (upstreamClient && !fallbackBreaker.allow()) {
            return sendJson(req, res, 200, {
              ok: false,
              degraded: true,
              reason: 'circuit-open',
            });
          }

          const started = Date.now();
          const signal = AbortSignal.timeout(route.timeoutMs);
          let data;
          const shared = cache.inflightGet(key);
          try {
            if (shared) {
              data = await shared;
            } else {
              const promise = Promise.resolve().then(() =>
                client(routeKey, validation.value, signal),
              );
              cache.inflightSet(key, promise);
              try {
                data = await promise;
              } finally {
                cache.inflightDelete(key);
              }
            }
            if (upstreamClient) fallbackBreaker.recordSuccess();
            const project = ROUTE_PROJECT[routeKey];
            data = project ? project(data) : data;
            // Fixed-shape projections such as ops/cabin never emit
            // `{ empty: true }`; inspect their projected fields instead so a
            // missing lookup gets the short negative TTL.
            const isEmptyResult = isEmptyProjection(routeKey, data);
            if (trackMismatch(validation.value, data)) {
              cache.put(key, data, {
                negative: true,
                ttlMs: CACHE_TTL_MS.track.negative,
              });
              reportSourceResult(route.capability, 'variflight', {
                ok: false,
                error: 'flight-mismatch',
                ms: Date.now() - started,
              });
              return sendJson(req, res, 200, {
                ok: false,
                degraded: true,
                reason: 'flight-mismatch',
                source: 'variflight',
                data: null,
              });
            }
            const positiveTtl =
              routeKey === 'track'
                ? trackLandedCacheTtlMs(data)
                : CACHE_TTL_MS[routeKey].positive;
            cache.put(key, data, {
              negative: isEmptyResult,
              ttlMs: isEmptyResult
                ? CACHE_TTL_MS[routeKey].negative
                : positiveTtl,
            });
            reportSourceResult(route.capability, 'variflight', {
              ok: true,
              ms: Date.now() - started,
            });
            return sendJson(req, res, 200, {
              ok: true,
              degraded: false,
              source: 'variflight',
              data,
            });
          } catch (error) {
            if (upstreamClient) fallbackBreaker.recordFailure();
            reportSourceResult(route.capability, 'variflight', {
              ok: false,
              error: error?.message || String(error),
              ms: Date.now() - started,
            });
            const reason =
              error?.code === 'VARIFLIGHT_CIRCUIT_OPEN'
                ? 'circuit-open'
                : 'upstream-error';
            return sendJson(req, res, 200, {
              ok: false,
              degraded: true,
              reason,
            });
          }
        },
      );
    }
  }

  return {
    name: 'variflight-proxy',
    configureServer: install,
    configurePreviewServer: install,
  };
}

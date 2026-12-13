/**
 * server/providers/aircraft/history.js — 本地 SQLite 航迹历史库（从 FlightMap 合并）。
 *
 * 与 flight-web 既有的 /api/flights/track（OpenSky 在线回填）语义不同：
 * 本模块读的是随工程分发的 30 天本地历史库 data/tracks.db（31,140 行），
 * 走独立路径 /api/flights/track/local，绝不覆盖或干扰在线回填链路。
 *
 * Node 22 无内置 sqlite、工程坚持零第三方 npm 依赖，故用系统 Python 子进程
 * 只读查询。hex 严格白名单校验，参数经 argv 传给同目录的 track_query.py，
 * 无 SQL 拼接，杜绝注入。Windows 下 python3 常是应用商店别名或根本不存在，
 * 因此启动时按 FLIGHTWEB_PYTHON / PYTHON / python3 / python / py -3 探测一次，
 * 选中真正能执行的解释器并缓存；查询逻辑落在独立 .py 文件，避免内联脚本
 * 在 Windows 下被 python3 拒绝。
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientNetworkKey, makeRateLimiter } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { HISTORY_QUERY_TIMEOUT_MS } from '../common/timeouts.js';

const execFileAsync = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const DB_PATH = join(ROOT, 'data', 'tracks.db');
const QUERY_PY = join(
  dirname(fileURLToPath(import.meta.url)),
  'track_query.py',
);

/**
 * Windows 上 `python3` 经常只是微软商店的占位别名，execFile 返回 9009 而不
 * 是真正的 Python。这里按优先级探测一次并缓存，避免每个请求都 fork 失败。
 * 显式配置 FLIGHTWEB_PYTHON / PYTHON 时优先使用，便于用户指向 venv。
 */
const PYTHON_CANDIDATES = [
  process.env.FLIGHTWEB_PYTHON,
  process.env.PYTHON,
  'python3',
  'python',
  'py',
].filter(Boolean);

/** @type {Promise<{command:string,prefix:string[]}>|null} */
let pythonCommandPromise = null;

async function probePython(command) {
  const prefix = command === 'py' ? ['-3'] : [];
  await execFileAsync(command, [...prefix, '--version'], { timeout: 3000 });
  return { command, prefix };
}

export async function resolvePythonCommand() {
  if (!pythonCommandPromise) {
    pythonCommandPromise = (async () => {
      for (const command of PYTHON_CANDIDATES) {
        try {
          return await probePython(command);
        } catch {
          // 继续尝试下一个候选；应用商店别名会以 9009 失败。
        }
      }
      throw new Error(
        'no usable Python interpreter (tried FLIGHTWEB_PYTHON, PYTHON, python3, python, py -3)',
      );
    })();
    // 所有候选都失败时清空缓存，修好 PATH 后下一次调用可重新探测。
    pythonCommandPromise.catch(() => {
      pythonCommandPromise = null;
    });
  }
  return pythonCommandPromise;
}

function pythonInvocation(python, args) {
  return [python.command, [...python.prefix, ...args]];
}

/** 判断本地历史库是否可用（有库文件 + python3 可读）。P2-2：尊重 options.dbPath。 */
export async function historyStatus(options = {}) {
  const dbPath = options.dbPath || DB_PATH;
  if (!existsSync(dbPath)) return { available: false, reason: 'no-db' };
  try {
    const python = options.execImpl
      ? { command: 'python3', prefix: [] }
      : await resolvePythonCommand();
    const exec = options.execImpl || execFileAsync;
    const [command, args] = pythonInvocation(python, [
      QUERY_PY,
      dbPath,
      'count',
    ]);
    const { stdout } = await exec(command, args, {
      timeout: HISTORY_QUERY_TIMEOUT_MS,
    });
    return { available: true, db: dbPath, ...JSON.parse(stdout.trim()) };
  } catch (err) {
    return { available: false, reason: String(err?.message || err) };
  }
}

/** Local SQLite query point cap. A long flight sampled every 5 s can exceed
 *  5,000 fixes, and taking the latest N rows would silently drop its origin;
 *  the client preserves both endpoints when it caps the render geometry. */
export const LOCAL_TRACK_MAX_POINTS = 12000;

/**
 * Query one aircraft's locally archived track without going through HTTP.
 *
 * Shared by `/api/flights/track/local` and the online track proxy's fallback
 * chain. Callers that already have a request budget can pass `execImpl` for
 * tests; production uses the promisified `execFile`.
 *
 * @param {string} hex
 * @param {{dbPath?:string,hours?:number,maxPoints?:number,execImpl?:Function,timeoutMs?:number,since?:number,signal?:AbortSignal}} [options]
 * @returns {Promise<{icao24:string,path:any[],count:number,available:boolean,source:string}>}
 */
export async function queryLocalTrack(hex, options = {}) {
  const dbPath = options.dbPath || DB_PATH;
  const hours = Math.min(720, Math.max(1, Number(options.hours) || 72));
  const maxPoints = Math.min(
    LOCAL_TRACK_MAX_POINTS,
    Math.max(2, Number(options.maxPoints) || LOCAL_TRACK_MAX_POINTS),
  );
  const empty = {
    icao24: hex,
    path: [],
    count: 0,
    available: false,
    source: 'local-sqlite',
  };
  if (!existsSync(dbPath)) return empty;
  const since =
    Number.isFinite(options.since) && options.since > 0
      ? Math.floor(options.since)
      : Math.floor(Date.now() / 1000) - hours * 3600;
  const exec = options.execImpl || execFileAsync;
  const python = options.execImpl
    ? { command: 'python3', prefix: [] }
    : await resolvePythonCommand();
  const [command, args] = pythonInvocation(python, [
    QUERY_PY,
    dbPath,
    'track',
    hex,
    String(since),
    String(maxPoints),
  ]);
  const { stdout } = await exec(command, args, {
    timeout: options.timeoutMs || HISTORY_QUERY_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    signal: options.signal,
  });
  const body = JSON.parse(stdout.trim());
  return {
    ...empty,
    ...body,
    icao24: hex,
    available: body?.available !== false,
    source: body?.source || 'local-sqlite',
  };
}

/**
 * Vite plugin: GET /api/flights/track/local?icao24=<hex6>[&hours=72]
 * → { icao24, path: [[epochSec, lat, lon, altM, trk, 0], ...], count, source }
 * P1-3：path[0] 为绝对 epoch 秒、path[3] 为米，与在线 tracks.js 口径一致；
 * 消费端 normalizeAircraftTrack(path, { baseTimeMs: 0 }) 直接解析。
 */
export function trackHistoryProxy(options = {}) {
  const dbPath = options.dbPath || DB_PATH;
  // B-2：测试可注入受控的子进程实现/并发上限；生产一律走默认值。
  const execImpl = options.execImpl || execFileAsync;
  const maxConcurrent = options.maxConcurrent || 2;
  const CACHE_MS = 60_000;
  const CACHE_MAX = 200;
  /** @type {Map<string, {at:number, body:any}>} */
  const cache = new Map();
  /**
   * B-2（P1 安全）：键空间是 1670 万个 ICAO24，缓存未命中就 fork 一个 python3
   * 子进程且无任何限流，等于把本机进程表交给任意扫描者。与 opensky.js 同一
   * 口径：限流卡在上游/子进程调用之前（缓存命中不扣额度），另加并发信号量
   * 限制同时存活的 python3 子进程数，超出直接 429 + Retry-After。
   */
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: options.ratePerMin || 30,
    globalMax: (options.ratePerMin || 30) * 4,
  });
  let running = 0;

  function cachePut(key, body) {
    cache.set(key, { at: Date.now(), body });
    if (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  function install(server) {
    server.middlewares.use('/api/flights/track/local', async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        req.resume?.();
        res.writeHead(405, {
          'content-type': 'text/plain; charset=utf-8',
          allow: 'GET, HEAD',
          'cache-control': 'no-store',
        });
        res.end('Method Not Allowed');
        return;
      }
      // 跨站页面不得借访客的浏览器 fork 子进程；回环工具与同源请求照常。
      if (admitSameSiteKeyless(req, res)) return;
      const url = new URL(req.url || '/', 'http://localhost');
      const hex = (url.searchParams.get('icao24') || '').toLowerCase();
      if (!/^[0-9a-f]{6}$/.test(hex)) {
        res.writeHead(400, {
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'icao24 必须是 6 位十六进制' }),
        );
        return;
      }
      const hours = Math.min(
        720,
        Math.max(1, Number(url.searchParams.get('hours')) || 72),
      );
      const key = `${hex}:${hours}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < CACHE_MS) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-history-cache': 'HIT',
        });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(hit.body));
        return;
      }
      if (!existsSync(dbPath)) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({
                icao24: hex,
                path: [],
                count: 0,
                available: false,
              }),
        );
        return;
      }
      // 限流在缓存命中分支之后：命中零成本，不扣额度；未命中才计桶。
      if (!allow(clientNetworkKey(req))) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '10',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'Rate limit exceeded' }),
        );
        return;
      }
      // 并发信号量：同时最多 maxConcurrent 个 python3 子进程，超出即 429。
      if (running >= maxConcurrent) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '2',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({ error: 'Too many concurrent history queries' }),
        );
        return;
      }
      const clientAbort = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          clientAbort.abort(
            new DOMException('Client disconnected', 'AbortError'),
          );
        }
      };
      res.on?.('close', onClose);
      running += 1;
      try {
        const body = await queryLocalTrack(hex, {
          dbPath,
          hours,
          execImpl,
          maxPoints: LOCAL_TRACK_MAX_POINTS,
          signal: clientAbort.signal,
        });
        if (clientAbort.signal.aborted) return;
        cachePut(key, body);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-history-cache': 'MISS',
        });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
      } catch {
        if (clientAbort.signal.aborted) return;
        // P1-4：失败不写缓存——否则 60s 内命中分支返回与响应不同构的 body，
        // 且上游恢复后仍空轨迹一分钟。
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(
          req.method === 'HEAD'
            ? undefined
            : JSON.stringify({
                icao24: hex,
                path: [],
                count: 0,
                available: false,
              }),
        );
      } finally {
        if (typeof res.off === 'function') res.off('close', onClose);
        else res.removeListener?.('close', onClose);
        running -= 1;
      }
    });
  }

  return {
    name: 'track-history-local',
    configureServer: install,
    configurePreviewServer: install,
  };
}

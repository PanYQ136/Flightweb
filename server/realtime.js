/**
 * R13：socket.io 实时推送通道（additive）。
 *
 * 设计边界（重要）：
 *  - 这是**加速通道**，不是唯一数据源：既有 30 s 轮询完全保留，socket 只在
 *    连上且收到合法快照时触发一次即时 pump。socket 故障/断线/无服务端时，
 *    页面行为与原轮询一致，门禁不受影响。
 *  - 服务端从内部 middleware 栈取 /api/flights，复用 provider 现有缓存，
 *    不额外打上游（OpenSky 429 预算零影响）。
 *  - 只在有订阅者时启动定时器；最后一个客户端断开即停，零空转。
 *  - 只广播精简快照（observedAt / source / count），不广播整份航班数组：
 *    客户端收到通知后仍走既有 /api/flights 拉取，避免大包与重复解析。
 */

import { Server } from 'socket.io';
import { FEED_IDS } from '../src/state/feedChain.js';

const DEFAULT_INTERVAL_MS = 15_000;
const MIN_INTERVAL_MS = 5_000;
const ROOM = 'flights';

/**
 * A-8：subscribe 载荷校验（纯函数）。客户端（src/app/realtimeClient.js）在
 * connect 后 emit('subscribe', { src })，src 必须是合法 feed id；非法/缺失
 * 返回 null，由调用方显式回执错误，不再静默吞掉。
 * @param {unknown} payload
 * @returns {string|null}
 */
export function normalizeSubscribeSrc(payload) {
  const src = String(
    (payload && typeof payload === 'object' ? payload.src : '') || '',
  )
    .trim()
    .toLowerCase();
  return FEED_IDS.includes(src) ? src : null;
}

/**
 * 把内部 middleware 栈包成一个可调用的取快照函数。
 * 复用 server.mjs 已安装的 providers，不新开 fetch、不碰上游。
 */
export function internalFlightFetcher(stack, { timeoutMs = 10_000 } = {}) {
  return function fetchSnapshot(query = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const done = (result, error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      // Keep this timer ref'd: a snapshot that never answers must still settle
      // the promise; unref would let an otherwise-idle process exit first.
      timer = setTimeout(() => {
        done(
          null,
          new Error(`flights snapshot timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      const FakeRes = class {
        constructor() {
          this.headers = {};
          this.statusCode = 200;
          this.headersSent = false;
          this.writableEnded = false;
          this.chunks = [];
          this.body = '';
        }
        setHeader(k, v) {
          this.headers[String(k).toLowerCase()] = v;
        }
        getHeader(k) {
          return this.headers[String(k).toLowerCase()];
        }
        writeHead(status, headers = {}) {
          this.statusCode = status;
          this.headersSent = true;
          for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
        }
        write(chunk) {
          this.headersSent = true;
          if (chunk != null) {
            this.chunks.push(
              Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
            );
          }
          return true;
        }
        end(chunk) {
          if (this.writableEnded) return;
          this.writableEnded = true;
          this.headersSent = true;
          if (chunk != null) {
            this.chunks.push(
              Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
            );
          }
          this.body = Buffer.concat(this.chunks).toString('utf8');
          done({
            status: this.statusCode,
            headers: this.headers,
            body: this.body,
          });
        }
      };
      const params = new URLSearchParams();
      if (Number.isFinite(query.lat) && Number.isFinite(query.lon)) {
        params.set('lat', query.lat.toFixed(4));
        params.set('lon', query.lon.toFixed(4));
      }
      if (query.src) params.set('src', query.src);
      const q = params.size ? `?${params}` : '';
      const req = {
        method: 'GET',
        url: `/api/flights${q}`,
        originalUrl: `/api/flights${q}`,
        headers: {},
        resume() {},
      };
      const res = new FakeRes();
      try {
        stack.handle(req, res, (error) => {
          if (error) done(null, error);
        });
      } catch (e) {
        done(null, e);
      }
    });
  };
}

/** 从内部响应里投影出可安全广播的通知载荷；失败返回 null（静默）。 */
export function projectNotification(result) {
  if (!result || result.status !== 200 || !result.body) return null;
  try {
    const payload = JSON.parse(result.body);
    const states = Array.isArray(payload?.states) ? payload.states.length : 0;
    return {
      observedAtMs: Number.isFinite(payload?.time)
        ? payload.time * 1000
        : Date.now(),
      source:
        result.headers['x-flight-source'] ||
        result.headers['x-feed-source'] ||
        'flights',
      count: states,
      at: Date.now(),
    };
  } catch {
    return null;
  }
}

/**
 * 在现有 http server 上挂 socket.io；返回 { close, tick, io }。
 * `fetcher` 为 internalFlightFetcher(stack) 或测试注入的同形函数。
 */
export function attachRealtime(
  httpServer,
  { fetcher, intervalMs = DEFAULT_INTERVAL_MS } = {},
) {
  if (!httpServer || typeof fetcher !== 'function')
    return { close() {}, tick() {}, io: null };
  const interval = Math.max(
    MIN_INTERVAL_MS,
    Number.isFinite(intervalMs) ? intervalMs : DEFAULT_INTERVAL_MS,
  );
  const io = new Server(httpServer, {
    path: '/adsb/socket.io',
    serveClient: false,
    transports: ['websocket', 'polling'],
    cors: { origin: false }, // 同源；跨端口仍靠 CORS_ORIGINS 的 HTTP 规则
  });
  let timer = null;
  let subscribers = 0;
  let inFlight = false;
  let pendingTick = false;
  /** @type {Set<import('socket.io').Socket>} 在线订阅者（tick 按 src 分组用）。 */
  const sockets = new Set();

  async function tick() {
    if (subscribers <= 0) return;
    if (inFlight) {
      pendingTick = true;
      return;
    }
    inFlight = true;
    try {
      // A-8：subscribe 的 src 真正生效——按订阅源分组取快照，各组只收到
      // 自己所选源的通知。未订阅（或旧客户端）保持原 global 语义。
      // 内部取数复用 provider 缓存，不额外打上游。
      const groups = new Map();
      for (const socket of sockets) {
        const src = FEED_IDS.includes(socket.data.src) ? socket.data.src : '';
        if (!groups.has(src)) groups.set(src, []);
        groups.get(src).push(socket);
      }
      if (groups.size === 0) groups.set('', []);
      for (const [src, group] of groups) {
        const result = await fetcher(src ? { src } : {});
        const notice = projectNotification(result);
        if (!notice) continue;
        if (group.length === 0) io.to(ROOM).emit('flights:snapshot', notice);
        else
          for (const socket of group) socket.emit('flights:snapshot', notice);
      }
    } catch {
      /* 静默：socket 是加速通道，失败时轮询照常 */
    } finally {
      inFlight = false;
      if (pendingTick) {
        pendingTick = false;
        void tick();
      }
    }
  }

  function startTimer() {
    if (timer != null || subscribers <= 0) return;
    timer = setInterval(() => void tick(), interval);
    timer.unref?.();
  }
  function stopTimer() {
    if (timer != null) {
      clearInterval(timer);
      timer = null;
    }
  }

  io.on('connection', (socket) => {
    subscribers += 1;
    sockets.add(socket);
    socket.join(ROOM);
    // 握手即推一次，连接后立刻有数据，不用等第一个 interval。
    void tick();
    startTimer();
    socket.on('subscribe', (payload) => {
      // A-8：载荷显式校验并回执。合法 src 记入 socket.data，tick 按源分组
      // 取快照；非法载荷回执 subscribe:error，不再静默丢弃。
      const src = normalizeSubscribeSrc(payload);
      if (!src) {
        socket.emit('subscribe:error', {
          error: 'invalid src',
          allowed: [...FEED_IDS],
        });
        return;
      }
      socket.data.src = src;
      socket.emit('subscribe:ok', { src });
      // 订阅源变化后立即推一次该源快照，不用等下一个 interval。
      void tick();
    });
    socket.on('disconnect', () => {
      sockets.delete(socket);
      subscribers = Math.max(0, subscribers - 1);
      if (subscribers === 0) stopTimer();
    });
  });

  return {
    io,
    tick,
    get subscribers() {
      return subscribers;
    },
    close() {
      stopTimer();
      io.close();
    },
  };
}

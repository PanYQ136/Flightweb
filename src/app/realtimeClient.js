/**
 * R13：socket.io 实时加速客户端（additive）。
 *
 * 设计边界：
 *  - 动态 import `socket.io-client`，让单测/无 socket 环境零成本；加载失败
 *    即视为不可用，返回 noop 客户端，页面继续走既有 30 s 轮询。
 *  - 收到 `flights:snapshot` 通知后只调用 onSnapshot 回调（由 app 触发既有
 *    pump），不替换航班数据管线；通知里的 count/source 仅用于状态显示。
 *  - 断线/重连由 socket.io 自己管理；本模块不加任何定时器。
 *  - demo 模式与 verify=1 不启用，避免门禁被实时事件扰动。
 */

const SOCKET_PATH = '/adsb/socket.io';

export function shouldUseRealtime({
  search = globalThis.location?.search || '',
  mode = 'live',
  ioCtor = globalThis.io || null,
} = {}) {
  if (mode !== 'live') return false;
  const q = new URLSearchParams(search);
  const demo = q.get('demo');
  // 与 createFlightsApp 的 readInitialMode() 同口径：?demo=0 / ?demo=false
  // 是显式 live，不是 demo；只有其它非空取值才关闭实时加速。
  if (demo != null && demo !== '0' && demo !== 'false') return false;
  if (q.get('realtime') === '0' || q.get('norealtime') === '1') return false;
  if (q.get('verify') === '1') return false;
  return true;
}

/**
 * @param {{onSnapshot:Function, getSource?:Function, ioFactory?:Function, fetchImpl?:Function, search?:string}} options
 * @returns {{close:Function, get connected():boolean, get available():boolean}}
 */
export function createRealtimeClient({
  onSnapshot = () => {},
  getSource = () => 'opensky',
  ioFactory = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const noop = {
    close() {},
    resubscribe() {},
    get connected() {
      return false;
    },
    get available() {
      return false;
    },
  };
  if (typeof onSnapshot !== 'function') return noop;

  let disposed = false;
  let socket = null;

  // 动态 import 只在启用时尝试；离线/构建环境失败即静默降级。
  const connect = async () => {
    if (disposed) return;
    try {
      let io = ioFactory;
      if (typeof io !== 'function') {
        const mod = await import('socket.io-client');
        io = mod.io;
      }
      if (typeof io !== 'function' || disposed) return;
      socket = io({
        path: SOCKET_PATH,
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionDelay: 2000,
        timeout: 5000,
      });
      socket.on('connect', () => {
        try {
          socket.emit('subscribe', { src: getSource() });
        } catch {
          /* 订阅失败不影响连接本身 */
        }
      });
      socket.on('flights:snapshot', (notice) => {
        if (disposed || !notice || typeof notice !== 'object') return;
        if (!Number.isFinite(notice.at)) return;
        try {
          onSnapshot(notice);
        } catch {
          /* 回调异常不得冒泡到 socket 事件循环 */
        }
      });
      // 连接/错误一律静默：轮询是权威通道，socket 只做加速。
      socket.on('connect_error', () => {});
      socket.on('error', () => {});
    } catch {
      socket = null;
    }
  };
  void connect();

  return {
    close() {
      disposed = true;
      try {
        socket?.disconnect?.();
      } catch {
        /* 关闭失败静默 */
      }
      socket = null;
    },
    resubscribe() {
      try {
        socket?.emit?.('subscribe', { src: getSource() });
      } catch {
        /* 重订阅失败静默，轮询兜底 */
      }
    },
    get connected() {
      return Boolean(socket?.connected);
    },
    get available() {
      return Boolean(socket);
    },
  };
}

/**
 * 代理信任口径（P1-1）：全仓库唯一的「这台机器信不信 XFF」判定。
 *
 * 之前 rate-limit 与 same-site 各读一套 env（TRUSTED_PROXY / FLIGHTWEB_TRUST_PROXY），
 * 同一份反代部署要配两处才一致，配漏一处就出现「限流按代理 IP 计桶」或
 * 「成本路由把反代加的转发头当跨站」的割裂。这里统一成一条规则：
 *
 * - loopback（127.0.0.0/8、::1、IPv4-mapped 形式）自动可信，本机 Nginx /
 *   Cloudflare Tunnel 部署开箱可用；
 * - 远程反代必须把出口 IP 列进 FLIGHTWEB_TRUST_PROXY（兼容旧名 TRUSTED_PROXY），
 *   逗号分隔；
 * - `1`/`true` 这类布尔写法不再代表「信任任意远端 peer」——那等于让任何直连者
 *   自带 XFF 伪造额度，这里直接忽略布尔 token，只认具体地址。
 *
 * env 必须惰性读取：ESM 顶层求值早于 loadLocalEnv()，模块加载时读会漏掉
 * .env.local 里刚写入的值。
 */
const BOOLEAN_TOKENS = new Set([
  '0',
  '1',
  'true',
  'false',
  'yes',
  'no',
  'on',
  'off',
]);

const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/**
 * Whether a socket peer address is this machine: IPv4 loopback in any of its
 * forms (`127.0.0.0/8`, including the IPv4-mapped `::ffff:127.x` a dual-stack
 * listener reports) or the IPv6 loopback. Non-address keys are not loopback.
 * @param {string} address
 * @returns {boolean}
 */
export function isLoopbackPeer(address) {
  const raw = String(address || '');
  const v4 = IPV4_MAPPED_RE.exec(raw)?.[1] ?? raw;
  return v4.startsWith('127.') || raw === '::1';
}

function trustedProxyList() {
  const raw = String(
    process.env.FLIGHTWEB_TRUST_PROXY ?? process.env.TRUSTED_PROXY ?? '',
  );
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && !BOOLEAN_TOKENS.has(s.toLowerCase())),
  );
}

/**
 * 取 XFF 里真实的前一跳：从右往左跳过已知可信代理，第一个不可信的地址就是
 * 客户端。XFF 左侧客户端可随意伪造，只有代理追加的右侧部分可信。
 */
function rightmostUntrustedHop(xff, trusted) {
  const hops = String(xff || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const raw = hops[i];
    const bare = raw.replace(/^::ffff:/i, '');
    if (isLoopbackPeer(raw) || trusted.has(raw) || trusted.has(bare)) continue;
    return bare;
  }
  return null;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {{peer: string, normalizedPeer: string, isLoopback: boolean, trusted: boolean, clientIp: string}}
 */
export function resolveProxyTrust(req) {
  const peer = String(req?.socket?.remoteAddress || 'local');
  const normalizedPeer = peer.replace(/^::ffff:/i, '');
  const isLoopback = isLoopbackPeer(peer);
  const trustedList = trustedProxyList();
  const trusted = trustedList.has(peer) || trustedList.has(normalizedPeer);
  const clientIp =
    (trusted || isLoopback
      ? rightmostUntrustedHop(req?.headers?.['x-forwarded-for'], trustedList)
      : null) || peer;
  return { peer, normalizedPeer, isLoopback, trusted, clientIp };
}

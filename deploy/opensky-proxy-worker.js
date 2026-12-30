/**
 * FlightWeb OpenSky 免费 Serverless 代理出口（Cloudflare Workers 免费层）。
 *
 * 仅转发两个合法请求，不作为通用开放代理：
 *   POST /token   -> https://auth.opensky-network.org/.../openid-connect/token
 *   GET  /states  -> https://opensky-network.org/api/states/all?extended=1&...
 *
 * Vercel 函数出口到 194.209.200.34 的 TCP 连接超时（UND_ERR_CONNECT_TIMEOUT），
 * 因此由本 Worker 从 Cloudflare 边缘网络访问 OpenSky，再把响应原样流式返回。
 * 不含任何密钥；OAuth client_id/secret 仍只存在于 Vercel 环境变量并随每次请求转发。
 */
const AUTH_TOKEN_URL =
  'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const STATES_URL = 'https://opensky-network.org/api/states/all';
const REQUIRED_HEADER = 'x-flightweb-proxy';
const REQUIRED_VALUE = 'flightweb-v1';

export default {
  async fetch(request) {
    if (request.headers.get(REQUIRED_HEADER) !== REQUIRED_VALUE) {
      return new Response('Forbidden', { status: 403 });
    }
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/token') {
      const headers = new Headers({
        'content-type':
          request.headers.get('content-type') ||
          'application/x-www-form-urlencoded',
        accept: 'application/json',
      });
      return fetch(AUTH_TOKEN_URL, {
        method: 'POST',
        headers,
        body: await request.arrayBuffer(),
      });
    }

    if (request.method === 'GET' && url.pathname === '/states') {
      const target = new URL(STATES_URL);
      target.search = url.search;
      const headers = new Headers({ accept: 'application/json' });
      const auth = request.headers.get('authorization');
      if (auth) headers.set('authorization', auth);
      return fetch(target.toString(), { method: 'GET', headers });
    }

    return new Response('Not found', { status: 404 });
  },
};

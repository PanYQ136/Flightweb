/**
 * FlightWeb 启动器：自动发现本机 Clash/FlClash 的 7890 混合代理。
 *
 * 为什么要这一层：adsbdb、HexDB、adsb.lol 在当前网络被直连重置，而
 * aviationweather.gov、adsb.fi、OpenSky 又能直连。Node 22 的
 * `--use-env-proxy` 支持 `NO_PROXY`，所以只在检测到 7890 时启用代理，
 * 并把能直连的源写进 NO_PROXY，避免天气等源被代理绕坏。
 *
 * 显式设置 FLIGHTWEB_PROXY / HTTPS_PROXY 时永远优先；没有代理时按直连跑。
 */
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PROXY_HOST = '127.0.0.1';
const PROXY_PORT = 7890;
const DIRECT_HOSTS = [
  '127.0.0.1',
  'localhost',
  'aviationweather.gov',
  'opendata.adsb.fi',
  'opensky-network.org',
  'api.planespotters.net',
];

function canConnect(host, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

const explicitProxy =
  process.env.FLIGHTWEB_PROXY ||
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  '';
const detectedProxy = (await canConnect(PROXY_HOST, PROXY_PORT))
  ? `http://${PROXY_HOST}:${PROXY_PORT}`
  : '';
const proxy = explicitProxy || detectedProxy;

const env = { ...process.env };
// 正式启动永远用固定端口：把可能残留的测试端口和旧 PORT 清掉，避免 shell
// 环境把服务带到别的号。测试请用 scripts/with-test-server.mjs。
delete env.PORT;
delete env.FLIGHTWEB_TEST_PORT;
if (proxy) {
  env.HTTP_PROXY ||= proxy;
  env.HTTPS_PROXY ||= proxy;
  const existing = String(env.NO_PROXY || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  env.NO_PROXY = [...new Set([...existing, ...DIRECT_HOSTS])].join(',');
}

const child = spawn(process.execPath, ['--use-env-proxy', 'server.mjs'], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
  windowsHide: true,
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});

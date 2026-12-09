/**
 * 在临时端口上跑一次测试，并保证退出时把测试服务和端口一起收干净。
 *
 * 用法：
 *   node scripts/with-test-server.mjs --port 4312 -- node scripts/verify-detail.mjs http://127.0.0.1:4312/
 *   npm run test:server -- --port 4312 -- node scripts/verify-detail.mjs http://127.0.0.1:4312/
 *
 * 约束：
 * - 端口必须是 1-65535，且不能是正式端口 4325；正式服务只认 4325。
 * - 测试服务只通过 FLIGHTWEB_TEST_PORT 覆盖，不碰 PORT。
 * - 退出时恢复 _logs/current-port.txt，避免测试端口留给桌面启动器。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLIGHTWEB_PORT } from '../server/port.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT_FILE = join(ROOT, '_logs', 'current-port.txt');
const IS_WIN = process.platform === 'win32';

function fail(message) {
  process.stderr.write(`[test-server] ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  let port = 0;
  let commandIndex = -1;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--') {
      commandIndex = i + 1;
      break;
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(
      '用法：node scripts/with-test-server.mjs --port <1-65535> -- <command> [args...]',
    );
  }
  if (port === FLIGHTWEB_PORT) {
    fail(`测试端口不能是正式端口 ${FLIGHTWEB_PORT}；正式服务请直接 npm start`);
  }
  if (commandIndex < 0 || commandIndex >= argv.length) {
    fail(
      '缺少测试命令，请在 -- 之后传入，例如：-- node scripts/verify-detail.mjs <url>',
    );
  }
  return {
    port,
    command: argv[commandIndex],
    args: argv.slice(commandIndex + 1),
  };
}

function probe(urlPath) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: urlPath, timeout: 1000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve(res.statusCode === 200 && body.includes('cesiumContainer'));
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

let port = 0;

function portIsFree() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (free) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(free);
    };
    socket.once('connect', () => done(false));
    socket.once('error', () => done(true));
    socket.setTimeout(500, () => done(true));
  });
}

async function waitForServer(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe('/')) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function waitForPortFree(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portIsFree()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

function killTree(pid) {
  if (!pid) return;
  if (IS_WIN) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
}

function restorePortFile(snapshot) {
  try {
    if (snapshot === null) {
      if (existsSync(PORT_FILE)) unlinkSync(PORT_FILE);
      return;
    }
    writeFileSync(PORT_FILE, snapshot, 'utf8');
  } catch {
    /* best effort */
  }
}

const options = parseArgs(process.argv.slice(2));
port = options.port;

const snapshot = existsSync(PORT_FILE) ? readFileSync(PORT_FILE, 'utf8') : null;
const env = { ...process.env, FLIGHTWEB_TEST_PORT: String(port) };
delete env.PORT;

let child = null;
let testChild = null;
let cleaning = false;

async function cleanup() {
  if (cleaning) return;
  cleaning = true;
  if (testChild && !testChild.killed) killTree(testChild.pid);
  if (child && !child.killed) killTree(child.pid);
  restorePortFile(snapshot);
  const free = await waitForPortFree();
  if (!free) {
    process.stderr.write(`[test-server] 端口 ${port} 仍被占用，请手动检查\n`);
  } else {
    process.stdout.write(`[test-server] 端口 ${port} 已释放\n`);
  }
}

function exitWith(code) {
  cleanup().finally(() => process.exit(code));
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => exitWith(signal === 'SIGINT' ? 130 : 143));
}

child = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
  windowsHide: true,
});

child.once('error', (error) => {
  process.stderr.write(`[test-server] 无法启动服务：${error.message}\n`);
  exitWith(1);
});

child.once('exit', (code) => {
  if (!cleaning) {
    process.stderr.write(
      `[test-server] 服务提前退出，code=${code ?? 'null'}\n`,
    );
    exitWith(code || 1);
  }
});

const ready = await waitForServer();
if (!ready) {
  process.stderr.write(`[test-server] 等待 http://127.0.0.1:${port}/ 超时\n`);
  exitWith(1);
}

process.stdout.write(
  `[test-server] 已启动 http://127.0.0.1:${port}/，开始测试\n`,
);

testChild = spawn(options.command, options.args, {
  cwd: ROOT,
  env,
  stdio: 'inherit',
  windowsHide: true,
});

testChild.once('error', (error) => {
  process.stderr.write(`[test-server] 无法启动测试命令：${error.message}\n`);
  exitWith(1);
});

testChild.once('exit', (code, signal) => {
  if (signal) {
    process.stderr.write(`[test-server] 测试命令被信号 ${signal} 终止\n`);
    exitWith(1);
    return;
  }
  exitWith(code ?? 0);
});

/**
 * FlightWeb 的唯一固定端口。
 *
 * 生产入口 `server.mjs`、Vite dev、Vite preview 和桌面启动器都从这里取端口，
 * 避免四个入口各自维护一个默认值后漂移。
 *
 * 测试端口只允许通过 `FLIGHTWEB_TEST_PORT` 临时覆盖，且必须显式设置；普通的
 * `PORT` 环境变量不再生效，防止某个 shell 里遗留的 `PORT=8080` 把正式服务
 * 带到别的端口。测试脚本应使用 `scripts/with-test-server.mjs`，它会在退出时
 * 杀掉测试服务并恢复 `_logs/current-port.txt`。
 */
export const FLIGHTWEB_PORT = 4325;

export const FLIGHTWEB_TEST_PORT_ENV = 'FLIGHTWEB_TEST_PORT';

/**
 * 解析当前进程应监听的端口。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function resolveFlightWebPort(env = process.env) {
  const raw = env[FLIGHTWEB_TEST_PORT_ENV];
  if (raw === undefined || raw === '') return FLIGHTWEB_PORT;

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `${FLIGHTWEB_TEST_PORT_ENV} must be an integer between 1 and 65535, got "${raw}"`,
    );
  }
  if (port === FLIGHTWEB_PORT) {
    throw new Error(
      `${FLIGHTWEB_TEST_PORT_ENV} must differ from the fixed port ${FLIGHTWEB_PORT}; ` +
        'unset it to run the normal service',
    );
  }
  return port;
}

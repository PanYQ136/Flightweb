/**
 * Run a verification script inside ego(lite)'s Node harness.
 *
 * ego-browser receives the whole script on stdin, so the script can use
 * `taskSpace`, `page` and the rest of the ego API without importing a browser
 * driver or starting Chrome.
 *
 * Usage: node scripts/run-ego.mjs scripts/verify-layout-ego.mjs
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

/**
 * ego harness 经 stdin 收脚本，且不向脚本传 process.argv / process.env。
 * 这里把 runner 自己的 argv[3..] 序列化成 globalThis.__EGO_PARAMS 注入脚本顶部，
 * 让 verify 脚本能拿到URL/开关参数（如 --no-sweep --minutes=30）。不读参数的脚本无感。
 *
 * @param {URL|string} scriptUrl
 * @param {string[]} [params] - args after the script path
 * @returns {Promise<number>} child exit code
 */
export function runEgoScript(scriptUrl, params = []) {
  const scriptPath =
    scriptUrl instanceof URL ? fileURLToPath(scriptUrl) : String(scriptUrl);
  const executable =
    process.env.EGO_BROWSER ||
    (process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser');
  const preamble =
    'globalThis.__EGO_PARAMS = ' +
    JSON.stringify(params) +
    ';\n' +
    'globalThis.__EGO_PROJECT_ROOT = ' +
    JSON.stringify(projectRoot.replaceAll('\\', '/')) +
    ';\n' +
    'globalThis.__FLIGHTWEB_PATHS = ' +
    JSON.stringify({
      artifact: process.env.FLIGHTWEB_ARTIFACT_DIR || 'D:/System/文档/Doubao',
      tmp: process.env.FLIGHTWEB_TMP_DIR || 'D:/FlightWeb/05-临时',
      workbuddy:
        process.env.FLIGHTWEB_WORKBUDDY_DIR || 'C:/Users/13680/.workbuddy',
      projectRoot: projectRoot.replaceAll('\\', '/'),
    }) +
    ';\n';

  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['nodejs'], {
      cwd: projectRoot,
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));

    child.stdin.write(preamble, (err) => {
      if (err) return reject(err);
      const input = createReadStream(scriptPath);
      input.once('error', reject);
      input.pipe(child.stdin);
    });
  });
}

const invokedDirectly =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const target = process.argv[2];
  if (!target) {
    console.error('usage: node scripts/run-ego.mjs <script.mjs>');
    process.exit(2);
  }
  const params = process.argv.slice(3);
  process.exit(await runEgoScript(path.resolve(projectRoot, target), params));
}

import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Browser binary discovery for the verify scripts.
 *
 * `puppeteer-core` deliberately ships no browser, so the launch target has to
 * come from the environment. Resolution order:
 *
 *   1. `CHROME_PATH` — explicit override, wins unconditionally.
 *   2. Puppeteer's own download cache (`~/.cache/puppeteer/chrome/*`), newest
 *      build first. That is what `npx puppeteer browsers install chrome` fills.
 *   3. A system-wide Chrome install.
 *   4. Microsoft Edge as a last-resort Chromium (Windows only).
 *
 * The returned shape is `{ executablePath, source }` so callers can log which
 * target they got instead of silently trusting a hard-coded personal path.
 *
 * @param {Record<string, string|undefined>} [environment] - Env source.
 * @returns {{executablePath: string, source: string}} Resolved launch target.
 * @throws {Error} When no Chromium-family browser can be located.
 */
export function resolveChromeExecutable(environment = process.env) {
  const explicit = String(environment.CHROME_PATH ?? '').trim();
  if (explicit) return { executablePath: explicit, source: 'CHROME_PATH' };

  for (const candidate of cachedPuppeteerChromes()) {
    return { executablePath: candidate, source: 'puppeteer-cache' };
  }
  for (const candidate of systemChromes()) {
    if (existsSync(candidate)) {
      return { executablePath: candidate, source: 'system-chrome' };
    }
  }
  for (const candidate of systemEdges()) {
    if (existsSync(candidate)) {
      return { executablePath: candidate, source: 'system-edge' };
    }
  }

  throw new Error(
    '未找到可用的 Chromium 浏览器。请安装 Chrome / Edge，' +
      '或执行 `npx puppeteer browsers install chrome`，' +
      '或用环境变量 CHROME_PATH 指向浏览器可执行文件。',
  );
}

/**
 * Revision segments of a puppeteer build dir name (`win64-150.0.7871.24`),
 * or `[]` when the name carries none.
 * @param {string} name - Directory name inside the cache's `chrome/` folder.
 * @returns {number[]} Numeric revision segments, major version first.
 */
function revisionParts(name) {
  const match = /-(\d+(?:\.\d+)*)$/.exec(String(name));
  return match ? match[1].split('.').map(Number) : [];
}

/**
 * Newest-first comparator for build dirs. A bare `sort()` compares names as
 * strings, which ranks `win64-99.x` above `win64-150.x`; compare the parsed
 * revision numbers instead.
 * @param {string} a - First build dir name.
 * @param {string} b - Second build dir name.
 * @returns {number} Negative when `a` is newer.
 */
function compareBuildNames(a, b) {
  const pa = revisionParts(a);
  const pb = revisionParts(b);
  const length = Math.max(pa.length, pb.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (pb[i] ?? -1) - (pa[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Newest-first list of Chrome builds inside the puppeteer download cache. */
function cachedPuppeteerChromes() {
  const roots = [
    process.env.PUPPETEER_CACHE_DIR,
    path.join(os.homedir(), '.cache', 'puppeteer'),
    path.join(os.homedir(), 'AppData', 'Local', 'puppeteer'),
  ].filter(Boolean);
  const suffix =
    process.platform === 'win32'
      ? path.join('chrome-win64', 'chrome.exe')
      : process.platform === 'darwin'
        ? path.join(
            'chrome-mac',
            'Chromium.app',
            'Contents',
            'MacOS',
            'Chromium',
          )
        : path.join('chrome-linux64', 'chrome');
  const found = [];
  for (const root of roots) {
    const chromeDir = path.join(root, 'chrome');
    if (!existsSync(chromeDir)) continue;
    let builds = [];
    try {
      builds = readdirSync(chromeDir);
    } catch {
      continue;
    }
    builds.sort(compareBuildNames);
    for (const build of builds) {
      const candidate = path.join(chromeDir, build, suffix);
      if (existsSync(candidate)) found.push(candidate);
    }
  }
  return found;
}

function systemChromes() {
  if (process.platform === 'win32') {
    const bases = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    return bases.map((base) =>
      path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
}

function systemEdges() {
  if (process.platform !== 'win32') return [];
  const bases = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
  ].filter(Boolean);
  return bases.map((base) =>
    path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  );
}

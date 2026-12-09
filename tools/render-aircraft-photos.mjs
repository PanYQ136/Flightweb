/**
 * R8：离线渲染飞机证件照 → data/photos/generated/<family>-<airline|base>.png。
 * 512×320、侧前 3/4 视角（tools/photo-render.html，经 /tools 静态挂载）。
 * 覆盖：全部家族底漆 + 通用底漆 _base + 注册航司（airlineRegistry）与涂装 manifest
 * 的交集组合；无 UV 家族只渲染底漆（与 3D 路由同口径）。
 *
 * 健壮化（2026-11-22，C1）：
 *  - 每 job 增量落盘 _logs/photo-render.json（历史版本只在结尾写，进程死亡丢全部进度）
 *  - 每 50 张换 page，防 Cesium 模型缓存随页面累积导致后期 OOM/静默死亡
 *  - 单 job 失败重试 1 次；失败记录带 stack + page 错误计数
 *  - CLI：node tools/render-aircraft-photos.mjs [baseUrl] [--force] [--families=a320,b747]
 *    [--limit=N]（只渲前 N 个待渲 job，用于试跑） [--retry=1]
 * 产物与命中率日志：_logs/photo-render.json。资产随工程本地保留，禁 push。
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveChromeExecutable } from '../scripts/chrome-exec.mjs';
import { LIVERY_MANIFEST } from '../src/domain/liveryManifest.js';
import { MODEL_ASSETS } from '../src/domain/aircraftType.js';
import { AIRLINES } from '../src/domain/airlineRegistry.js';
import { isNoUvFamily, liveryModelUrl } from '../src/data/liveryRegistry.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(resolve(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const BASE = (
  process.argv.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const FORCE = process.argv.includes('--force');
const familiesArg = process.argv.find((a) => a.startsWith('--families='));
const FAMILY_FILTER = familiesArg
  ? familiesArg
      .slice('--families='.length)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : null;
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const LIMIT = limitArg
  ? Math.max(0, Number(limitArg.slice('--limit='.length)) || 0)
  : 0;
const retryArg = process.argv.find((a) => a.startsWith('--retry='));
const RETRY = retryArg
  ? Math.max(0, Number(retryArg.slice('--retry='.length)) || 0)
  : 1;
const PAGE_RECYCLE_EVERY = 50;
const OUT_DIR = resolve(ROOT, 'data/photos/generated');
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(resolve(ROOT, '_logs'), { recursive: true });

const carriers = new Set(
  Object.values(AIRLINES)
    .map((a) => String(a?.icao || '').toUpperCase())
    .filter(Boolean),
);
const jobs = [];
for (const family of Object.keys(MODEL_ASSETS)) {
  if (FAMILY_FILTER && !FAMILY_FILTER.includes(family)) continue;
  jobs.push({ name: `${family}-base`, url: MODEL_ASSETS[family].url });
  if (isNoUvFamily(family)) continue;
  for (const airline of LIVERY_MANIFEST[family] || []) {
    if (!carriers.has(String(airline).toUpperCase())) continue;
    const url = liveryModelUrl(family, airline);
    if (url)
      jobs.push({ name: `${family}-${String(airline).toLowerCase()}`, url });
  }
}
if (!FAMILY_FILTER) jobs.push({ name: '_base', url: MODEL_ASSETS.a320.url });

const pending = jobs.filter(
  (job) => FORCE || !existsSync(resolve(OUT_DIR, `${job.name}.png`)),
);
const todo = LIMIT > 0 ? pending.slice(0, LIMIT) : pending;

const { executablePath } = resolveChromeExecutable();
const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: [
    '--no-sandbox',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--disable-dev-shm-usage',
  ],
});
const LOG_PATH = resolve(ROOT, '_logs/photo-render.json');
const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  rendered: 0,
  skipped: jobs.length - todo.length,
  total: jobs.length,
  failed: [],
};
let closing = false;
/** 每个 job 后增量落盘，防进程死亡丢进度。失败回退 tmp 再改名。 */
const flushLog = () => {
  const payload = JSON.stringify(report, null, 2);
  try {
    writeFileSync(LOG_PATH, payload);
  } catch {
    try {
      const tmp = LOG_PATH + '.tmp';
      writeFileSync(tmp, payload);
      renameSync(tmp, LOG_PATH);
    } catch (e2) {
      console.warn(
        '[photo-render] log flush failed:',
        (e2?.message || e2).slice(0, 80),
      );
    }
  }
};
browser.on('disconnected', () => {
  if (closing) return;
  console.error(
    '[photo-render] browser disconnected unexpectedly; progress flushed to disk.',
  );
  flushLog();
  process.exitCode = 1;
});

const newPage = async () => {
  const page = await browser.newPage();
  await page.setViewport({ width: 560, height: 360 });
  page._photoPageErrors = 0;
  page.on('pageerror', () => {
    page._photoPageErrors += 1;
  });
  await page.goto(`${BASE}/tools/photo-render.html`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForFunction('window.__ready === true', { timeout: 60000 });
  return page;
};

let page = await newPage();
let sinceRecycle = 0;
for (const job of todo) {
  const out = resolve(OUT_DIR, `${job.name}.png`);
  let done = false;
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRY && !done; attempt++) {
    try {
      const dataUrl = await page.evaluate((u) => window.__shot(u), job.url);
      const b64 = String(dataUrl).split(',')[1];
      if (!b64 || b64.length < 2000) throw new Error('empty-shot');
      writeFileSync(out, Buffer.from(b64, 'base64'));
      report.rendered++;
      done = true;
    } catch (err) {
      lastErr = err;
      if (attempt < RETRY) {
        // 渲染页可能已进入坏状态：换页重试。
        try {
          await page.close();
        } catch {}
        page = await newPage();
        sinceRecycle = 0;
      }
    }
  }
  if (!done) {
    report.failed.push({
      name: job.name,
      url: job.url,
      error: String(lastErr?.message || lastErr),
      stack: lastErr?.stack
        ? String(lastErr.stack).split('\n').slice(0, 4).join(' | ')
        : null,
      pageErrors: page._photoPageErrors || 0,
    });
    console.warn(
      '[photo-render] FAILED',
      job.name,
      String(lastErr?.message || lastErr),
    );
  }
  sinceRecycle++;
  if (sinceRecycle >= PAGE_RECYCLE_EVERY) {
    try {
      await page.close();
    } catch {}
    page = await newPage();
    sinceRecycle = 0;
  }
  flushLog();
}
try {
  await page.close();
} catch {}
closing = true;
await browser.close();
flushLog();
console.log(
  JSON.stringify({
    total: report.total,
    rendered: report.rendered,
    skipped: report.skipped,
    failed: report.failed.length,
  }),
);
process.exitCode = report.failed.length ? 1 : 0;

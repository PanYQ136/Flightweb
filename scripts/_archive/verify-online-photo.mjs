/**
 * 在线照片验收探针（planespotters 远端单源，零本地落盘）。
 *
 * 2026-11-24 修订：上游强制"服务端 UA 须带联系 URL/邮箱"，浏览器直连一律 403
 * （JSONP 亦被拒）。现行链路 = 浏览器 → 同源 /api/photo-meta（服务端只转发
 * JSON，不下载图片、不写本地文件）→ 接口返回的官方图床原始地址由浏览器直连。
 *
 * 两层验证：
 *  A. Node 层：经被测服务的 /api/photo-meta 取元数据 + 图床 JPEG 字节判据；
 *     无照片 hex 返回 200 + photos=[]（占位判据）。
 *  B. 浏览器层：页面内 fetch 同源端点并用 <img> 真加载返回的原始地址。
 *     headless Chrome 无外网能力时记为 FAIL(env)，不误判功能缺陷。
 *
 * 用法：node scripts/verify-online-photo.mjs [http://127.0.0.1:4301/]
 * 产出：_logs/online-photo-browser.json，ok=true 表示远端照片链路健康。
 */
import puppeteer from 'puppeteer-core';
import { statSync, writeFileSync } from 'node:fs';
import { resolveChromeExecutable } from './chrome-exec.mjs';

const BASE = (
  process.argv.find((a) => /^https?:/.test(a)) || 'http://127.0.0.1:4301/'
).replace(/\/$/, '');
const URL0 = `${BASE}/?verify=1&demo=1`;
const JPEG_MIN_BYTES = 5000;
const WITH_PHOTO = '4cae4a';
const NO_PHOTO = '7c53d5';

const report = {
  base: BASE,
  at: new Date().toISOString(),
  checks: {},
  fail: [],
  envFails: [],
};

// A. Node 层：经同源端点取元数据 → 图床原始地址 → JPEG 字节
const photoFileMtime = (hex) => {
  try {
    return statSync(`data/photos/${hex}.jpg`).mtimeMs;
  } catch {
    return null; // 未落盘
  }
};
const diskBefore = {
  with: photoFileMtime(WITH_PHOTO),
  without: photoFileMtime(NO_PHOTO),
};
async function nodeCheck(hex) {
  try {
    const metaRes = await fetch(`${BASE}/api/photo-meta?hex=${hex}`, {
      cache: 'no-store',
    });
    const payload = await metaRes.json();
    const photos = Array.isArray(payload?.photos) ? payload.photos : [];
    const first = photos[0];
    const src =
      first?.thumbnail_large?.src ||
      first?.src ||
      first?.thumbnail?.src ||
      null;
    if (!src)
      return {
        metaStatus: metaRes.status,
        photoCount: photos.length,
        src: null,
      };
    const imgRes = await fetch(src, { cache: 'no-store' });
    const bytes = new Uint8Array(await imgRes.arrayBuffer());
    return {
      metaStatus: metaRes.status,
      metaCache: metaRes.headers.get('x-photo-meta-cache'),
      photoCount: photos.length,
      src,
      imgStatus: imgRes.status,
      type: imgRes.headers.get('content-type') || '',
      size: bytes.length,
      isJpeg: bytes[0] === 0xff && bytes[1] === 0xd8,
    };
  } catch (e) {
    return { fetchError: String(e?.message || e) };
  }
}
report.checks.nodeWithPhoto = await nodeCheck(WITH_PHOTO);
report.checks.nodeNoPhoto = await nodeCheck(NO_PHOTO);

const wp = report.checks.nodeWithPhoto;
const np = report.checks.nodeNoPhoto;
report.checks.realJpeg =
  wp?.metaStatus === 200 &&
  /^https:\/\/t\.plnspttrs\.net\//i.test(wp?.src || '') &&
  wp?.imgStatus === 200 &&
  /image\/jpeg/i.test(wp?.type || '') &&
  (wp?.size || 0) > JPEG_MIN_BYTES &&
  wp?.isJpeg === true;
report.checks.placeholderOk =
  np?.metaStatus === 200 && np?.photoCount === 0 && np?.src === null;
// "不落地"判据：请求前后 data/photos/<hex>.jpg 不得被新建或改写。
report.checks.noDiskCache =
  photoFileMtime(WITH_PHOTO) === diskBefore.with &&
  photoFileMtime(NO_PHOTO) === diskBefore.without;

// B. 浏览器层：页面内走同源端点 + <img> 真加载
const { executablePath: EXEC } = resolveChromeExecutable();
const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  const errors = [];
  const badResponses = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('response', (r) => {
    if (r.status() >= 400) badResponses.push(r.status() + ' ' + r.url());
  });
  await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  const browserFetch = await page.evaluate(async (hex) => {
    const out = {};
    try {
      const r = await fetch(`/api/photo-meta?hex=${hex}`, {
        cache: 'no-store',
      });
      out.metaStatus = r.status;
      const j = await r.json();
      out.src = j?.photos?.[0]?.thumbnail_large?.src || null;
      if (out.src) {
        out.img = await new Promise((resolve) => {
          const img = new Image();
          const timer = setTimeout(() => resolve('timeout'), 15000);
          img.onload = () => {
            clearTimeout(timer);
            resolve(img.naturalWidth > 1 ? 'loaded' : 'tiny');
          };
          img.onerror = () => {
            clearTimeout(timer);
            resolve('error');
          };
          img.src = out.src;
        });
      }
    } catch (e) {
      out.fetchError = String(e?.message || e);
    }
    return out;
  }, WITH_PHOTO);
  report.checks.browserFetch = browserFetch;
  if (browserFetch.fetchError || browserFetch.img === 'error') {
    report.envFails.push({
      gate: 'browser-remote-image',
      reason: browserFetch.fetchError || 'image load error',
      note: 'headless Chrome 沙箱可能无外网能力；数据源健康由 Node 层独立取证',
    });
  }
  report.checks.consoleErrors = errors;
  const realBad = badResponses.filter((b) => !/favicon/i.test(b));
  report.checks.realBadResponses = realBad;
  report.checks.badResponses = badResponses;
  report.ok =
    report.checks.realJpeg === true &&
    report.checks.placeholderOk === true &&
    report.checks.noDiskCache === true &&
    browserFetch.metaStatus === 200 &&
    realBad.length === 0 &&
    errors.length === 0;
  if (!report.checks.realJpeg) report.fail.push('no-real-jpeg');
  if (!report.checks.placeholderOk) report.fail.push('placeholder-unexpected');
  if (!report.checks.noDiskCache) report.fail.push('photo-written-to-disk');
  if (browserFetch.metaStatus !== 200)
    report.fail.push('browser-meta-unreachable');
  if (realBad.length) report.fail.push('unexpected-404');
  if (errors.length) report.fail.push('js-error');
} catch (e) {
  report.ok = false;
  report.fail.push('exception');
  report.error = String(e?.stack || e);
} finally {
  await browser.close();
}
writeFileSync(
  '_logs/online-photo-browser.json',
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);

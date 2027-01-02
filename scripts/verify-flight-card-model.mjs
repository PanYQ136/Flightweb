/**
 * 详情卡 3D 机模（three.js 独立模块）小范围实测。
 *
 * 用法：
 *   node scripts/verify-flight-card-model.mjs               # 自包含：esbuild 临时打包 + 内置静态服务
 *   node scripts/verify-flight-card-model.mjs http://127.0.0.1:4325   # 复用已启动的 dev/preview 服务
 *
 * 自包含模式会读取根目录 flight-card-model-check.html 里的 module 脚本，把
 * `/src/three/flightCardModel/viewer.js` 改写成相对路径，用 esbuild 打包到
 * `_logs/cardmodel-verify/`（可再生临时目录），并由脚本内置的 node:http 静态
 * 服务提供 `/index.html`、`/app.js` 与 `/models/**`（映射 public/models）。
 *
 * 覆盖：
 *   1) 内置 a320.glb：WebGL 初始化、GLB 加载、包围盒/适配距离、渲染调用数、
 *      无 poses 时 applyPose 安全空转、容器 resize 后重新适配、dispose 释放统计；
 *   2) FSLTL a320-wide.glb + a320.poses.json：retarget 映射、applyPose 写入计数、dispose。
 * 截图落盘到 _logs/flight-card-model-*.jpg（验收通过后可删，失败留档）。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import {
  createReadStream,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = new URL('..', import.meta.url);
const projectDir = fileURLToPath(projectRoot);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();
const externalBase = process.argv.slice(2).find((a) => /^https?:/.test(a));
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });
const shotPath = (name) => fileURLToPath(new URL(name, OUT));

const FOV = 35;
const MARGIN = 1.15;

function fitDistance(radiusM, fovDeg, aspect, margin) {
  const hFov =
    (2 * Math.atan(Math.tan((fovDeg * Math.PI) / 360) * aspect) * 180) /
    Math.PI;
  const half = (Math.min(fovDeg, hFov) * Math.PI) / 360;
  return (margin * radiusM) / Math.sin(half);
}

/* ───────── 自包含模式：esbuild 打包 + 内置静态服务 ───────── */

let staticServer = null;
let targetBase = externalBase ? externalBase.replace(/\/$/, '') : '';
let pageFile = 'flight-card-model-check.html';

async function prepareSelfContained() {
  const { build } = require('esbuild');
  const dir = path.join(projectDir, '_logs', 'cardmodel-verify');
  mkdirSync(dir, { recursive: true });
  const htmlSource = readFileSync(
    path.join(projectDir, 'flight-card-model-check.html'),
    'utf8',
  );
  const scriptMatch = htmlSource.match(
    /<script type="module">([\s\S]*?)<\/script>/,
  );
  if (!scriptMatch) throw new Error('check html 里找不到 module 脚本');
  const viewerAbs = path.join(
    projectDir,
    'src',
    'three',
    'flightCardModel',
    'viewer.js',
  );
  let relViewer = path.relative(dir, viewerAbs).split(path.sep).join('/');
  if (!relViewer.startsWith('.')) relViewer = `./${relViewer}`;
  const entrySource = scriptMatch[1].replace(
    '/src/three/flightCardModel/viewer.js',
    relViewer,
  );
  const entryFile = path.join(dir, 'entry.js');
  const outFile = path.join(dir, 'app.js');
  writeFileSync(entryFile, entrySource, 'utf8');
  await build({
    entryPoints: [entryFile],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    target: ['chrome110'],
    logLevel: 'silent',
  });
  const htmlOut = htmlSource.replace(
    /<script type="module">[\s\S]*?<\/script>/,
    '<script type="module" src="./app.js"></script>',
  );
  writeFileSync(path.join(dir, 'index.html'), htmlOut, 'utf8');

  const modelsRoot = path.join(projectDir, 'public', 'models');
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.glb': 'model/gltf-binary',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
  };
  staticServer = createServer((req, res) => {
    let pathname = '/';
    try {
      pathname = decodeURIComponent(String(req.url || '/').split('?')[0]);
    } catch {
      res.statusCode = 400;
      res.end('bad path');
      return;
    }
    let file = null;
    if (pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      file = path.join(dir, 'index.html');
    } else if (pathname === '/app.js') {
      file = outFile;
    } else if (pathname.startsWith('/models/')) {
      const abs = path.resolve(modelsRoot, pathname.slice('/models/'.length));
      if (!abs.startsWith(modelsRoot + path.sep)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      file = abs;
    }
    if (!file) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    try {
      const st = statSync(file);
      if (!st.isFile()) throw new Error('not a file');
      res.setHeader(
        'Content-Type',
        mime[path.extname(file).toLowerCase()] || 'application/octet-stream',
      );
      res.setHeader('Content-Length', st.size);
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(file).pipe(res);
    } catch {
      res.statusCode = 404;
      res.end('not found');
    }
  });
  await new Promise((resolve, reject) => {
    staticServer.once('error', reject);
    staticServer.listen(0, '127.0.0.1', resolve);
  });
  targetBase = `http://127.0.0.1:${staticServer.address().port}`;
  pageFile = 'index.html';
}

const checks = [];
const failures = [];
function check(name, pass, detail) {
  const ok = Boolean(pass);
  checks.push({ name, ok, detail });
  if (!ok) failures.push(name);
}
const rel = (actual, expected) =>
  Math.abs(actual - expected) / Math.max(1e-9, Math.abs(expected));
const near = (actual, expected, tol = 1e-3) =>
  Number.isFinite(actual) && rel(actual, expected) <= tol;

const pageErrors = [];
let browser = null;
const report = {
  ok: false,
  mode: externalBase ? 'external-server' : 'self-contained',
  base: targetBase,
  checks,
  scenarios: {},
};

try {
  if (!externalBase) await prepareSelfContained();
  report.base = targetBase;

  browser = await puppeteer.launch({
    executablePath: EXEC,
    headless: true,
    args: [
      '--no-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-dev-shm-usage',
      '--window-size=1280,800',
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`);
  });

  async function openScenario(name, query, timeout = 120000) {
    pageErrors.length = 0;
    await page.goto(`${targetBase}/${pageFile}?${query}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(
      () =>
        Boolean(
          window.__cardModel &&
          (window.__cardModel.ready || window.__cardModel.error),
        ),
      { timeout },
    );
    const snap = await page.evaluate(() => {
      const cm = window.__cardModel;
      if (!cm || !cm.viewer) {
        return { error: cm ? cm.error : 'no __cardModel', stats: null };
      }
      return {
        error: cm.error,
        summary: cm.summary,
        apply: cm.apply,
        stats: cm.viewer.getStats(),
        canvasCount: document.querySelectorAll('#stage canvas').length,
        devicePixelRatio: window.devicePixelRatio,
      };
    });
    report.scenarios[name] = { ...snap };
    check(`${name}: 无页面错误`, !snap.error, snap.error || 'ok');
    check(`${name}: 无 console/page error`, pageErrors.length === 0, [
      ...pageErrors,
    ]);
    return snap;
  }

  async function screenshot(name, file) {
    const handle = await page.$('#stage');
    const target = shotPath(file);
    await handle.screenshot({ path: target, type: 'jpeg', quality: 90 });
    report.scenarios[name].screenshot = target;
  }

  /* ───────────── 场景 1：内置 a320.glb ───────────── */
  const a = await openScenario(
    'a320',
    'url=/models/a320.glb&scale=1&spin=0&w=420&h=420',
  );
  if (a.stats) {
    const s = a.stats;
    report.scenarios.a320.stats = s;
    check('a320: state=ready', s.state === 'ready', s.state);
    check(
      'a320: 画布 420×420',
      s.width === 420 && s.height === 420,
      `${s.width}×${s.height}`,
    );
    check('a320: 容器内恰好 1 个 canvas', a.canvasCount === 1, a.canvasCount);
    check(
      'a320: 单网格模型（meshCount=1，节点含场景根 ≥1）',
      s.meshCount === 1 && s.nodeCount >= 1,
      { meshCount: s.meshCount, nodeCount: s.nodeCount },
    );
    check('a320: 有渲染调用', s.calls > 0, s.calls);
    check('a320: 有三角形渲出', s.triangles > 0 && s.renderTriangles > 0, {
      meshTriangles: s.triangles,
      rendered: s.renderTriangles,
    });
    check('a320: 半径合理（>15m）', s.radiusM > 15, s.radiusM);
    const b = s.bounds || {};
    check(
      'a320: 包围盒尺寸对得上真实 A320（37.57/11.29/35.37）',
      rel(b.x, 37.57) < 0.02 &&
        rel(b.y, 11.29) < 0.02 &&
        rel(b.z, 35.37) < 0.02,
      b,
    );
    const expectedFit = fitDistance(s.radiusM, FOV, 1, MARGIN);
    check(
      'a320: 相机距离=fitDistance(r,35°,1,1.15)',
      near(s.distance, expectedFit, 1e-3) &&
        near(s.fitDistance, expectedFit, 1e-3),
      { distance: s.distance, expectedFit, fitDistance: s.fitDistance },
    );
    check(
      'a320: near/far 与手册口径一致',
      near(s.near, Math.max(0.01, expectedFit / 100), 1e-6) &&
        near(s.far, expectedFit * 10, 1e-6),
      { near: s.near, far: s.far },
    );
    check(
      'a320: DPR = min(devicePixelRatio, 2)',
      s.dpr === Math.min(a.devicePixelRatio || 1, 2),
      { dpr: s.dpr, devicePixelRatio: a.devicePixelRatio },
    );
    const noPose = await page.evaluate(() => ({
      applied: window.__cardModel.viewer.applyPose('l_gear', 1),
      names: window.__cardModel.viewer.getPoseAnimNames(),
    }));
    check(
      'a320: 无 poses 时 applyPose 安全空转',
      noPose.applied.applied === 0 && noPose.names.length === 0,
      noPose,
    );
    await screenshot('a320', 'flight-card-model-a320.jpg');

    // 容器变窄（300×500）→ ResizeObserver 触发重适配
    const resized = await page.evaluate(async () => {
      const stage = document.getElementById('stage');
      stage.style.width = '300px';
      stage.style.height = '500px';
      await new Promise((r) => setTimeout(r, 450));
      return window.__cardModel.viewer.getStats();
    });
    report.scenarios.a320.resized = resized;
    const narrowFit = fitDistance(resized.radiusM, FOV, 300 / 500, MARGIN);
    check(
      'a320: resize 后画布 300×500、aspect=0.6',
      resized.width === 300 &&
        resized.height === 500 &&
        near(resized.aspect, 0.6, 1e-3),
      { width: resized.width, height: resized.height, aspect: resized.aspect },
    );
    check(
      'a320: 窄画幅把相机推到新的 fit 距离',
      near(resized.distance, narrowFit, 1e-3) &&
        near(resized.fitDistance, narrowFit, 1e-3) &&
        resized.distance > expectedFit,
      {
        distance: resized.distance,
        narrowFit,
        before: expectedFit,
      },
    );

    // dispose：释放计数 + 画布移除 + 幂等
    const disposed = await page.evaluate(() => {
      const cm = window.__cardModel;
      const first = cm.dispose();
      const second = cm.dispose();
      return {
        first,
        second,
        state: cm.viewer.getStats().state,
        canvases: document.querySelectorAll('#stage canvas').length,
        statsAfter: cm.viewer.getStats(),
      };
    });
    report.scenarios.a320.dispose = disposed;
    const d = disposed.first || {};
    check(
      'a320: dispose 释放几何/材质/贴图',
      d.geometries >= 1 && d.materials >= 1 && d.textures >= 1,
      {
        geometries: d.geometries,
        materials: d.materials,
        textures: d.textures,
      },
    );
    check(
      'a320: dispose 释放环境（PMREM/RoomEnvironment）',
      d.env?.pmremGenerator === true &&
        d.env?.renderTarget === true &&
        d.env?.roomEnvironment === true,
      d.env,
    );
    check(
      'a320: dispose 归还 WebGL 上下文',
      d.renderer?.disposed === true && d.renderer?.contextReleased === true,
      d.renderer,
    );
    check(
      'a320: dispose 后 state=disposed 且 canvas 移除',
      disposed.state === 'disposed' && disposed.canvases === 0,
      { state: disposed.state, canvases: disposed.canvases },
    );
    check(
      'a320: 二次 dispose 幂等',
      JSON.stringify(disposed.first) === JSON.stringify(disposed.second),
      'same-summary',
    );
  }

  /* ───────────── 场景 2：FSLTL a320-wide + poses ───────────── */
  const f = await openScenario(
    'fsltl',
    'url=/models/fsltl/a320/a320-wide.glb&poses=/models/fsltl/a320/a320.poses.json&anim=l_gear&value=1&spin=0&w=420&h=420',
  );
  if (f.stats) {
    const s = f.stats;
    check('fsltl: state=ready', s.state === 'ready', s.state);
    check(
      'fsltl: 运行时节点 ≥229 且与 nodeCount 一致',
      s.retarget?.runtimeNodes >= 229 &&
        s.retarget.runtimeNodes === s.nodeCount,
      s.retarget,
    );
    check(
      'fsltl: retarget 映射成功（mapped>0）',
      s.retarget &&
        s.retarget.mapped > 0 &&
        s.retarget.sourceNodes >= s.retarget.mapped,
      s.retarget,
    );
    check(
      'fsltl: applyPose(l_gear,1) 写入成功',
      f.apply &&
        f.apply.applied > 0 &&
        f.apply.total > 0 &&
        f.apply.missing === 0 &&
        f.apply.animName === 'l_gear',
      f.apply,
    );
    check('fsltl: 有渲染调用/三角形', s.calls > 0 && s.renderTriangles > 0, {
      calls: s.calls,
      renderTriangles: s.renderTriangles,
    });
    const expectedFit = fitDistance(s.radiusM, FOV, 1, MARGIN);
    check(
      'fsltl: 相机距离=fitDistance(r,35°,1,1.15)',
      near(s.distance, expectedFit, 1e-3),
      { distance: s.distance, expectedFit },
    );
    await screenshot('fsltl', 'flight-card-model-fsltl-wide.jpg');
    const patch = await page.evaluate(() => ({
      half: window.__cardModel.viewer.applyPose('l_gear', 0.5),
      names: window.__cardModel.viewer.getPoseAnimNames().length,
      stats: window.__cardModel.viewer.getStats(),
    }));
    report.scenarios.fsltl.patch = patch;
    check(
      'fsltl: applyPose(l_gear,0.5) 再次写入',
      patch.half.applied > 0 && patch.half.animName === 'l_gear',
      patch.half,
    );
    check('fsltl: 至少 17 条动画可选', patch.names >= 17, patch.names);
    const disposed = await page.evaluate(() => {
      const cm = window.__cardModel;
      const first = cm.dispose();
      return {
        first,
        state: cm.viewer.getStats().state,
        canvases: document.querySelectorAll('#stage canvas').length,
      };
    });
    report.scenarios.fsltl.dispose = disposed;
    check(
      'fsltl: dispose 释放资源并移除画布',
      disposed.first.geometries >= 1 &&
        disposed.first.materials >= 1 &&
        disposed.state === 'disposed' &&
        disposed.canvases === 0,
      {
        geometries: disposed.first.geometries,
        materials: disposed.first.materials,
        state: disposed.state,
        canvases: disposed.canvases,
      },
    );
  }
} catch (err) {
  check('脚本执行', false, String((err && (err.stack || err.message)) || err));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (staticServer) await new Promise((resolve) => staticServer.close(resolve));
}

report.ok = failures.length === 0;
writeFileSync(
  new URL('flight-card-model.json', OUT),
  JSON.stringify(report, null, 2),
);
console.log(
  JSON.stringify(
    {
      ok: report.ok,
      mode: report.mode,
      base: report.base,
      failed: failures,
      checks: checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name}`),
    },
    null,
    2,
  ),
);
process.exitCode = report.ok ? 0 : 1;

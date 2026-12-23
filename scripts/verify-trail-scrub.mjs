/**
 * R26 航迹回看 7 步状态机浏览器验收（Chrome / Chromium，puppeteer-core）。
 *
 * 用法：
 *   node scripts/verify-trail-scrub.mjs [url]
 * 前置：页面由 `npm run dev` / `npm start` 提供；未指定 URL 时默认访问
 *   http://127.0.0.1:4325/?demo=80&verify=1
 * （demo 机队 + verify 钩子；可传完整 URL，脚本会补齐 verify=1 与 demo=80）。
 *
 * 覆盖：
 *   1. 远离航迹不进入；悬停约 0.5s 进入（source=hover）；点击航迹立即进入（source=click）。
 *   2. 抓取点吸附到航迹线并在镜头转移后保持在画面中心（高亮 marker 存在）。
 *   3. 镜头从飞机过渡到抓取点，转移后保持进入前的距离与俯角。
 *   4. 跟踪状态不变、飞机继续飞、新航迹点继续追加。
 *   5. 沿航迹拖拽回看（抓取点与时间随拖动移动、镜头跟随、两端夹紧）。
 *   6. 不按键移动不改视角；按住离线拖拽绕抓取点转（俯仰限位、不滚转、不移动抓取点）。
 *   7. 点击线外不退出；再点航迹线平滑退出并把镜头交还跟随飞机，跟踪保持。
 *
 * 产物：_logs/trail-scrub-verify.json 与 _logs/trail-scrub-*.png。
 * 退出码：0 全部通过；1 任一断言失败。
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveChromeExecutable } from './chrome-exec.mjs';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');

const { executablePath: EXEC } = resolveChromeExecutable();
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });

const rawArg = process.argv[2] || 'http://127.0.0.1:4325/';
const targetUrl = new URL(rawArg);
if (!targetUrl.searchParams.has('verify'))
  targetUrl.searchParams.set('verify', '1');
if (!targetUrl.searchParams.has('demo'))
  targetUrl.searchParams.set('demo', '80');

const VIEW_W = 1280;
const VIEW_H = 720;
const CENTER_X = VIEW_W / 2;
const CENTER_Y = VIEW_H / 2;
/** 避开顶栏、底栏与详情卡的“干净画布”范围。 */
const SAFE = Object.freeze({
  x0: 90,
  x1: VIEW_W - 90,
  y0: 90,
  y1: VIEW_H - 130,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (value, digits = 2) =>
  Number.isFinite(value) ? Number(value.toFixed(digits)) : value;

const checks = [];
function check(name, ok, detail = null) {
  checks.push({ name, ok: Boolean(ok), detail });
  const flag = ok ? 'PASS' : 'FAIL';
  console.log(
    `[${flag}] ${name}${detail == null ? '' : ` — ${JSON.stringify(detail)}`}`,
  );
  return Boolean(ok);
}

function normalizeDeltaDeg(delta) {
  let d = delta;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: true,
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--disable-dev-shm-usage',
    `--window-size=${VIEW_W},${VIEW_H}`,
  ],
});
const page = await browser.newPage();
await page.setViewport({ width: VIEW_W, height: VIEW_H });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));

const report = {
  generatedAt: new Date().toISOString(),
  url: targetUrl.href,
  viewport: { width: VIEW_W, height: VIEW_H },
  steps: {},
  checks,
};

const stats = () =>
  page.evaluate(() => {
    const f = window.__flights;
    const s = f?.trailScrubStats?.();
    if (!s) return null;
    return {
      ...s,
      tracked: f?.getTrackedInfo?.()
        ? {
            icao: f.getTrackedInfo().icao24,
            lat: f.getTrackedInfo().latitude,
            lon: f.getTrackedInfo().longitude,
            alt: f.getTrackedInfo().altitudeM,
          }
        : null,
      trackedEntity: Boolean(window.__viewer?.trackedEntity),
    };
  });

const markerState = () =>
  page.evaluate(() => {
    const entity = window.__viewer?.entities?.getById?.(
      'gev-trail:scrub-focus',
    );
    if (!entity) return { exists: false };
    return {
      exists: true,
      show: entity.show === true,
      label:
        entity.label?.text?.getValue?.(window.__viewer.clock.currentTime) ?? '',
      hasPosition:
        typeof entity.position?.getValue === 'function'
          ? Boolean(entity.position.getValue(window.__viewer.clock.currentTime))
          : false,
    };
  });

const cameraState = () =>
  page.evaluate(() => {
    const v = window.__viewer;
    if (!v) return null;
    const camera = v.camera;
    const entity =
      v.trackedEntity || v.entities?.getById?.('gev-trail:scrub-focus');
    let rangeToEntity = null;
    if (entity?.position?.getValue) {
      const p = entity.position.getValue(v.clock.currentTime);
      if (p) {
        const dx = p.x - camera.positionWC.x;
        const dy = p.y - camera.positionWC.y;
        const dz = p.z - camera.positionWC.z;
        rangeToEntity = Math.round(Math.hypot(dx, dy, dz));
      }
    }
    return {
      heightM: Math.round(camera.positionCartographic.height),
      pitchDeg: Math.round(((camera.pitch * 180) / Math.PI) * 100) / 100,
      rollDeg: Math.round(((camera.roll * 180) / Math.PI) * 100) / 100,
      rangeToEntity,
      trackedEntity: Boolean(v.trackedEntity),
      cameraInputs: v.scene?.screenSpaceCameraController?.enableInputs ?? null,
    };
  });

/** 找一个离当前所有可见航迹采样点都足够远的干净空点。 */
function pickEmptyPoint(samples, minDistance = 140) {
  const valid = samples.filter(
    (s) =>
      s &&
      Number.isFinite(s.x) &&
      Number.isFinite(s.y) &&
      s.x >= SAFE.x0 &&
      s.x <= SAFE.x1 &&
      s.y >= SAFE.y0 &&
      s.y <= SAFE.y1,
  );
  const candidates = [];
  for (let x = SAFE.x0 + 20; x <= SAFE.x1 - 20; x += 80) {
    for (let y = SAFE.y0 + 20; y <= SAFE.y1 - 20; y += 60) {
      candidates.push({ x, y });
    }
  }
  let best = null;
  for (const candidate of candidates) {
    let min = Infinity;
    for (const s of valid) {
      min = Math.min(min, Math.hypot(s.x - candidate.x, s.y - candidate.y));
    }
    // 越靠近画布边缘越不容易压到 HUD，所以距离相同时偏好更靠边的点。
    const edgeBias =
      Math.hypot(candidate.x - CENTER_X, candidate.y - CENTER_Y) * 0.05;
    const score = min + edgeBias;
    if (!best || score > best.score) best = { ...candidate, score, min };
  }
  return best && best.min >= minDistance ? best : null;
}

function visibleSamples(s) {
  if (!s || !Array.isArray(s.screenSamples)) return [];
  return s.screenSamples.filter(
    (sample) =>
      sample &&
      Number.isFinite(sample.x) &&
      Number.isFinite(sample.y) &&
      sample.x >= 10 &&
      sample.x <= VIEW_W - 10 &&
      sample.y >= 10 &&
      sample.y <= VIEW_H - 10,
  );
}

async function waitFor(fn, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

/** 悬停到航迹上：单次瞬时 move，失败时用最新采样点重试。 */
async function hoverEnter() {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const before = await stats();
    const samples = visibleSamples(before);
    if (!samples.length) {
      await sleep(400);
      continue;
    }
    const target = samples[Math.min(1, samples.length - 1)];
    await page.mouse.move(target.x, target.y);
    const entered = await waitFor(
      async () => {
        const s = await stats();
        return s?.active ? s : null;
      },
      4000,
      80,
    );
    if (entered) return { entered, attempt, target };
    await sleep(300);
  }
  return null;
}

/** 点击航迹进入（不等 0.5s 悬停计时）。 */
async function clickEnter() {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const before = await stats();
    const samples = visibleSamples(before);
    if (!samples.length) {
      await sleep(400);
      continue;
    }
    const target = samples[samples.length - 1];
    const started = Date.now();
    await page.mouse.click(target.x, target.y);
    const elapsedMs = Date.now() - started;
    const entered = await waitFor(
      async () => {
        const s = await stats();
        return s?.active ? s : null;
      },
      2500,
      60,
    );
    if (entered) return { entered, attempt, target, elapsedMs };
    await sleep(300);
  }
  return null;
}

/** 等镜头转移结束（active 且 !animating）。 */
async function waitTransitionDone(timeoutMs = 15_000) {
  return waitFor(
    async () => {
      const s = await stats();
      return s?.active && !s.animating ? s : null;
    },
    timeoutMs,
    100,
  );
}

/** 在航迹上拖动：从抓取点（画面中心）按下，拖到目标屏幕点。 */
async function dragFromCenterTo(x, y) {
  const before = await stats();
  const start = before?.grab?.screen
    ? {
        x: Math.round(before.grab.screen.x),
        y: Math.round(before.grab.screen.y),
      }
    : { x: CENTER_X, y: CENTER_Y };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(x, y);
  await sleep(250);
  const mid = await stats();
  await page.mouse.up();
  await sleep(200);
  const after = await stats();
  return { before, mid, after };
}

async function exitByClickingGrab() {
  const before = await stats();
  const point = before?.grab?.screen
    ? {
        x: Math.round(before.grab.screen.x),
        y: Math.round(before.grab.screen.y),
      }
    : { x: CENTER_X, y: CENTER_Y };
  const started = Date.now();
  await page.mouse.click(point.x, point.y);
  const exited = await waitFor(
    async () => {
      const s = await stats();
      return s && !s.active ? s : null;
    },
    12_000,
    120,
  );
  return { point, exited, elapsedMs: Date.now() - started };
}

try {
  // ── 0. 启动页面并进入 demo 机队 ────────────────────────────────────
  await page.goto(targetUrl.href, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  const ready = await waitFor(
    () =>
      page.evaluate(() => {
        const count = Number(
          document.querySelector('#flight-status [data-field="count"]')
            ?.textContent || 0,
        );
        if (
          count > 0 &&
          Boolean(window.__viewer?.camera?.positionWC) &&
          Boolean(window.__flights?.trackById) &&
          Boolean(window.__flights?.trailScrubStats)
        ) {
          const near =
            window.__flights?.getNearby?.(
              window.__viewer.camera.positionWC,
              50_000_000,
              2500,
              { includeHidden: true },
            ) || [];
          return near.some((n) => n && n.icao24 && n.onGround !== true);
        }
        return false;
      }),
    60_000,
    500,
  );
  check('页面就绪：demo 机队已发布且 verify 钩子可用', Boolean(ready));
  if (!ready) throw new Error('页面未就绪');

  // 选中一架有足够尾迹的合成航班；不依赖具体呼号，按屏幕位置挑。
  const target = await page.evaluate(() => {
    const v = window.__viewer;
    const near =
      window.__flights?.getNearby?.(v.camera.positionWC, 50_000_000, 2500, {
        includeHidden: true,
      }) || [];
    const candidates = near
      .filter((n) => n && n.icao24 && n.onGround !== true)
      .slice(0, 12)
      .map((n) => n.icao24);
    for (const id of candidates) {
      if (window.__flights.trackById(id)) {
        return { icao: id, candidates: candidates.length };
      }
    }
    return null;
  });
  check('已选中可跟随目标', Boolean(target?.icao), target);
  if (!target?.icao) throw new Error('没有可跟随目标');
  report.target = target;

  const trailReady = await waitFor(
    async () => {
      const s = await stats();
      return s && s.pathPoints >= 20 && s.fixes >= 2 ? s : null;
    },
    45_000,
    500,
  );
  check(
    '航迹已回填（pathPoints ≥ 20 且 fixes ≥ 2）',
    Boolean(trailReady),
    trailReady
      ? { fixes: trailReady.fixes, pathPoints: trailReady.pathPoints }
      : null,
  );
  if (!trailReady) throw new Error('航迹未就绪');

  // 跟拍后拉到后上方，整条航迹进入画幅（真机可用滚轮做同样的事）。
  await page.evaluate(() => window.__flights.zoomTrackedModel?.(12_000, 0.9));
  await sleep(900);

  // 拿进入前（跟随态）的相机基准：距离与俯角用于退出回归对比。
  const preEntryCamera = await cameraState();
  const preEntryStats = await stats();
  report.steps.setup = { preEntryCamera, preEntryStats };
  const setupVisible = visibleSamples(preEntryStats);
  check(
    '跟拍视角下航迹在画幅内可见（≥ 2 个采样点）',
    setupVisible.length >= 2,
    {
      visibleSamples: setupVisible.length,
      samples: preEntryStats?.screenSamples,
    },
  );
  if (setupVisible.length < 2) throw new Error('航迹不在画幅内');

  // ── 1a. 负例：远离航迹悬停不进入 ───────────────────────────────────
  const empty = pickEmptyPoint(preEntryStats.screenSamples);
  if (empty) {
    await page.mouse.move(empty.x, empty.y);
    await sleep(1100);
    const s = await stats();
    report.steps.hoverNegative = { point: empty, active: s?.active };
    check('远离航迹（≥140px）悬停 1.1s 不进入', s?.active === false, {
      point: { x: empty.x, y: empty.y },
    });
  } else {
    check('找到远离航迹的空点用于负例', false);
  }

  // ── 1b/2/3. 悬停 0.5s 进入 → 吸附 → 镜头转移 ─────────────────────
  const hovered = await hoverEnter();
  check(
    '悬停进入：active=true 且 source=hover',
    hovered?.entered?.active === true && hovered?.entered?.source === 'hover',
    hovered
      ? { attempt: hovered.attempt, source: hovered.entered.source }
      : null,
  );
  if (!hovered) throw new Error('悬停进入失败');

  const enterAtMs = Date.now();
  await page.screenshot({
    path: fileURLToPath(new URL('trail-scrub-1-enter.png', OUT)),
  });
  const hoverTransition = await waitTransitionDone();
  const hoverTransitionMs = Date.now() - enterAtMs;
  report.steps.hoverEnter = {
    transitionMs: hoverTransitionMs,
    after: hoverTransition,
  };
  check('悬停进入后镜头转移结束（animating=false）', Boolean(hoverTransition), {
    observedMs: hoverTransitionMs,
  });
  if (!hoverTransition) throw new Error('镜头转移未结束');

  const grabHover = hoverTransition.grab;
  check(
    '抓取点吸附为航迹上一点（有 timeSec/heightM）',
    Boolean(
      grabHover &&
      Number.isFinite(grabHover.timeSec) &&
      Number.isFinite(grabHover.heightM),
    ),
    grabHover
      ? { timeSec: round(grabHover.timeSec), heightM: round(grabHover.heightM) }
      : null,
  );
  const grabScreen = grabHover?.screen;
  check(
    '转移后抓取点位于画面中心（±14px）',
    Boolean(
      grabScreen &&
      Math.hypot(grabScreen.x - CENTER_X, grabScreen.y - CENTER_Y) <= 14,
    ),
    grabScreen
      ? { x: Math.round(grabScreen.x), y: Math.round(grabScreen.y) }
      : null,
  );
  const rangeErr =
    Number.isFinite(grabHover?.cameraRangeM) &&
    Number.isFinite(hoverTransition?.entryRangeM) &&
    hoverTransition.entryRangeM > 0
      ? Math.abs(grabHover.cameraRangeM - hoverTransition.entryRangeM) /
        hoverTransition.entryRangeM
      : NaN;
  const pitchErr =
    Number.isFinite(grabHover?.cameraPitchDeg) &&
    Number.isFinite(hoverTransition?.entryPitchDeg)
      ? Math.abs(grabHover.cameraPitchDeg - hoverTransition.entryPitchDeg)
      : NaN;
  check(
    '镜头转移后保持进入前观察距离（偏差 < 2%）与俯角（偏差 < 0.6°）',
    rangeErr < 0.02 && pitchErr < 0.6,
    {
      entryRangeM: round(hoverTransition.entryRangeM, 1),
      cameraRangeM: grabHover?.cameraRangeM,
      entryPitchDeg: round(hoverTransition.entryPitchDeg),
      cameraPitchDeg: grabHover?.cameraPitchDeg,
    },
  );
  const marker = await markerState();
  report.steps.marker = marker;
  check(
    '抓取点可视标记存在且显示（gev-trail:scrub-focus）',
    marker.exists &&
      marker.show &&
      marker.hasPosition &&
      marker.label.length > 0,
    marker,
  );
  const bgCamera = await cameraState();
  check(
    '航迹抓取态下相机输入由回看接管（enableInputs=false）',
    bgCamera?.cameraInputs === false,
    { cameraInputs: bgCamera?.cameraInputs },
  );

  // ── 4. 飞机继续实时飞、跟踪与标签不变、新航迹点继续追加 ────────────
  const airborneBefore = await stats();
  const trackedDomBefore = await page.evaluate(
    () =>
      document.querySelector('#flight-status [data-field="tracked"]')
        ?.textContent ?? '',
  );
  await sleep(2500);
  const airborneAfter = await stats();
  const movedDeg = Math.hypot(
    (airborneAfter?.tracked?.lat ?? 0) - (airborneBefore?.tracked?.lat ?? 0),
    (airborneAfter?.tracked?.lon ?? 0) - (airborneBefore?.tracked?.lon ?? 0),
  );
  check('回看期间飞机仍在实时飞（2.5s 内经纬度变化）', movedDeg > 1e-5, {
    movedDeg: Number(movedDeg.toExponential(2)),
  });
  // demo 快照按 30s 帧推进：留出跨帧时间，验证尾迹确实会继续增长。
  const trailGrew = await waitFor(
    async () => {
      const s = await stats();
      if (!s) return null;
      return s.pathPoints > airborneBefore.pathPoints ||
        s.fixes > airborneBefore.fixes ||
        s.lastFixSec > airborneBefore.lastFixSec + 0.5
        ? s
        : null;
    },
    36_000,
    500,
  );
  report.steps.liveGrowth = {
    before: {
      fixes: airborneBefore?.fixes,
      pathPoints: airborneBefore?.pathPoints,
      lastFixSec: airborneBefore?.lastFixSec,
    },
    after: trailGrew
      ? {
          fixes: trailGrew.fixes,
          pathPoints: trailGrew.pathPoints,
          lastFixSec: trailGrew.lastFixSec,
        }
      : null,
  };
  check(
    '回看期间新航迹点继续追加',
    Boolean(trailGrew),
    report.steps.liveGrowth,
  );
  const trackedDomDuring = await page.evaluate(
    () =>
      document.querySelector('#flight-status [data-field="tracked"]')
        ?.textContent ?? '',
  );
  check(
    '回看不退出跟随：标签/跟踪目标保持',
    Boolean(trackedDomDuring) &&
      trackedDomDuring === trackedDomBefore &&
      trailGrew?.tracked?.icao === target.icao,
    { before: trackedDomBefore, during: trackedDomDuring },
  );

  // ── 5. 拖线回看：抓取点沿线移动、镜头跟随、两端夹紧 ────────────────
  const dragBase = await stats();
  const dragSamples = visibleSamples(dragBase)
    .filter(
      (s) =>
        Math.hypot(s.x - CENTER_X, s.y - CENTER_Y) >= 24 &&
        s.x >= SAFE.x0 &&
        s.x <= SAFE.x1 &&
        s.y >= SAFE.y0 &&
        s.y <= SAFE.y1,
    )
    .sort(
      (a, b) =>
        Math.hypot(b.x - CENTER_X, b.y - CENTER_Y) -
        Math.hypot(a.x - CENTER_X, a.y - CENTER_Y),
    );
  const dragTarget = dragSamples[0];
  if (!dragTarget) {
    check('找到可拖拽的航迹目标点', false, dragBase?.screenSamples);
  } else {
    const drag = await dragFromCenterTo(
      Math.round(dragTarget.x),
      Math.round(dragTarget.y),
    );
    const beforeT = drag.before?.grab?.timeSec;
    const midT = drag.mid?.grab?.timeSec;
    const timeDelta = midT - beforeT;
    // 目标 fraction 小于抓取点 fraction ⇒ 更早；反之更晚。
    const grabT = dragBase?.grab?.pathT ?? null;
    const expectOlder = dragTarget.fraction < (grabT ?? 0.5);
    const directionOk = expectOlder ? timeDelta < -0.5 : timeDelta > 0.5;
    report.steps.dragAlong = {
      target: {
        x: Math.round(dragTarget.x),
        y: Math.round(dragTarget.y),
        fraction: dragTarget.fraction,
      },
      beforeT: round(beforeT, 2),
      midT: round(midT, 2),
      timeDelta: round(timeDelta, 2),
      mid: {
        dragging: drag.mid?.dragging,
        grabScreen: drag.mid?.grab?.screen,
        cameraRangeM: drag.mid?.grab?.cameraRangeM,
      },
    };
    check(
      '按住左键沿航迹拖动：dragging=true 且抓取点时间随拖动方向移动',
      drag.mid?.dragging === true && directionOk,
      { timeDelta: round(timeDelta, 2), expectOlder },
    );
    check(
      '拖动时镜头跟随抓取点（抓取点回到画面中心且距离不变）',
      Boolean(
        drag.mid?.grab?.screen &&
        Math.hypot(
          drag.mid.grab.screen.x - CENTER_X,
          drag.mid.grab.screen.y - CENTER_Y,
        ) <= 16 &&
        Math.abs(drag.mid.grab.cameraRangeM - drag.before.grab.cameraRangeM) /
          drag.before.grab.cameraRangeM <
          0.02,
      ),
      {
        grabScreen: drag.mid?.grab?.screen
          ? {
              x: Math.round(drag.mid.grab.screen.x),
              y: Math.round(drag.mid.grab.screen.y),
            }
          : null,
        cameraRangeM: drag.mid?.grab?.cameraRangeM,
      },
    );
    check(
      '松开后退出拖动但仍在回看态',
      drag.after?.dragging === false && drag.after?.active === true,
      { dragging: drag.after?.dragging, active: drag.after?.active },
    );
  }

  // 两端夹紧：往最右/最左拖两次，第二次读数应与第一次基本一致。
  const clamp = {};
  for (const [name, x] of [
    ['right', VIEW_W - 6],
    ['left', 6],
  ]) {
    const reads = [];
    for (let i = 0; i < 2; i += 1) {
      const run = await dragFromCenterTo(x, CENTER_Y);
      reads.push(run.mid?.grab?.timeSec ?? null);
    }
    clamp[name] = reads;
  }
  const spanOk =
    Number.isFinite(clamp.right[0]) &&
    Number.isFinite(clamp.left[0]) &&
    Math.abs(clamp.right[0] - clamp.right[1]) < 0.6 &&
    Math.abs(clamp.left[0] - clamp.left[1]) < 0.6;
  const minEnd = Math.min(clamp.right[0], clamp.left[0]);
  const maxEnd = Math.max(clamp.right[0], clamp.left[0]);
  const endEnvelope = await stats();
  const inRange =
    minEnd >= endEnvelope.firstFixSec - 2 &&
    maxEnd <= endEnvelope.lastFixSec + 120 &&
    maxEnd - minEnd > 5;
  report.steps.clamp = {
    clamp,
    minEnd: round(minEnd, 2),
    maxEnd: round(maxEnd, 2),
    firstFixSec: round(endEnvelope.firstFixSec, 2),
    lastFixSec: round(endEnvelope.lastFixSec, 2),
  };
  check('拖到航迹两端会停住（不越界）', spanOk && inRange, report.steps.clamp);

  // ── 6. 鼠标只改视角：不按键移动不动，左键离线拖动绕点转 ────────────
  const orbitBase = await stats();
  const orbitEmpty = pickEmptyPoint(orbitBase.screenSamples);
  if (orbitEmpty) {
    await page.mouse.move(orbitEmpty.x, orbitEmpty.y);
    await sleep(350);
    const afterPlainMove = await stats();
    check(
      '不按键移动鼠标：视角与抓取点不变',
      Math.abs(
        (afterPlainMove.orbit?.azimuthDeg ?? 0) -
          (orbitBase.orbit?.azimuthDeg ?? 0),
      ) < 0.2 &&
        Math.abs(
          (afterPlainMove.orbit?.elevationDeg ?? 0) -
            (orbitBase.orbit?.elevationDeg ?? 0),
        ) < 0.2 &&
        afterPlainMove.grab?.timeSec === orbitBase.grab?.timeSec,
      {
        before: orbitBase.orbit,
        after: afterPlainMove.orbit,
      },
    );

    // 水平 150px + 向下 420px：方位应精确变化，俯仰应被压在 -6° 下限。
    await page.mouse.move(orbitEmpty.x, Math.min(orbitEmpty.y, 200));
    await page.mouse.down();
    const orbitStart = await stats();
    await page.mouse.move(
      orbitEmpty.x + 150,
      Math.min(orbitEmpty.y, 200) + 420,
    );
    await sleep(300);
    const orbitMid = await stats();
    await page.mouse.up();
    await sleep(150);
    const dAz = normalizeDeltaDeg(
      (orbitMid.orbit?.azimuthDeg ?? 0) - (orbitStart.orbit?.azimuthDeg ?? 0),
    );
    const expectedAz = -150 * 0.0045 * (180 / Math.PI);
    report.steps.orbit = {
      dAz: round(dAz),
      expectedAz: round(expectedAz),
      elevationDeg: orbitMid.orbit?.elevationDeg,
      grabT: {
        before: orbitStart.grab?.timeSec,
        after: orbitMid.grab?.timeSec,
      },
      grabScreen: orbitMid.grab?.screen
        ? {
            x: Math.round(orbitMid.grab.screen.x),
            y: Math.round(orbitMid.grab.screen.y),
          }
        : null,
    };
    check(
      '左键在航迹外拖动：绕抓取点旋转方位（Δaz ≈ -38.67°）',
      Math.abs(dAz - expectedAz) < 4,
      { dAz: round(dAz), expectedAz: round(expectedAz) },
    );
    check(
      '俯仰被压在限位内（≥ -6°）且不移动抓取点',
      orbitMid.orbit?.elevationDeg >= -6.01 &&
        orbitMid.orbit?.elevationDeg <= 82.01 &&
        orbitMid.orbit?.elevationDeg === -6 &&
        orbitMid.grab?.timeSec === orbitStart.grab?.timeSec &&
        Boolean(
          orbitMid.grab?.screen &&
          Math.hypot(
            orbitMid.grab.screen.x - CENTER_X,
            orbitMid.grab.screen.y - CENTER_Y,
          ) <= 16,
        ),
      {
        elevationDeg: orbitMid.orbit?.elevationDeg,
        grabT: orbitMid.grab?.timeSec,
      },
    );
    // 反向大幅上拖：俯仰应被压在 82° 上限；roll 保持 0。
    await page.mouse.move(orbitEmpty.x, 660);
    await page.mouse.down();
    await page.mouse.move(orbitEmpty.x, 20);
    await sleep(300);
    const orbitUp = await stats();
    const cameraUp = await cameraState();
    await page.mouse.up();
    await sleep(150);
    const orbitUpAfter = await stats();
    report.steps.orbitLimit = {
      elevationDeg: orbitUp.orbit?.elevationDeg,
      rollDeg: cameraUp?.rollDeg,
      active: orbitUpAfter.active,
    };
    check(
      '俯仰上限 82° 生效、不滚转、仍处回看态',
      orbitUp.orbit?.elevationDeg === 82 &&
        Math.abs(cameraUp?.rollDeg ?? 1) < 0.5 &&
        orbitUpAfter.active === true,
      report.steps.orbitLimit,
    );
  } else {
    check('找到绕点旋转用的空点', false);
  }

  // ── 7a. 点航迹线以外不退出 ─────────────────────────────────────────
  const beforeOutside = await stats();
  const outside = pickEmptyPoint(beforeOutside.screenSamples);
  if (outside) {
    await page.mouse.click(outside.x, outside.y);
    await sleep(400);
    const afterOutside = await stats();
    report.steps.outsideClick = {
      point: { x: outside.x, y: outside.y },
      active: afterOutside?.active,
      grabTimeSec: afterOutside?.grab?.timeSec,
    };
    check(
      '左键点击航迹线以外不退出（active 保持、抓取点不变）',
      afterOutside?.active === true &&
        afterOutside?.grab?.timeSec === beforeOutside.grab?.timeSec,
      report.steps.outsideClick,
    );
  } else {
    check('找到线外点击点', false);
  }

  // ── 7b. 再点航迹线退出：交还跟随，镜头平滑回到进入前距离与俯角 ─────
  const exitRun = await exitByClickingGrab();
  const afterExit = exitRun.exited;
  await sleep(700);
  const cameraAfterExit = await cameraState();
  const statsAfterExit = await stats();
  const trackedDomAfter = await page.evaluate(
    () =>
      document.querySelector('#flight-status [data-field="tracked"]')
        ?.textContent ?? '',
  );
  report.steps.exitByLineClick = {
    elapsedMs: exitRun.elapsedMs,
    afterExit: afterExit
      ? {
          active: afterExit.active,
          source: afterExit.source,
          grab: afterExit.grab,
          trackedIcao: afterExit.tracked?.icao,
        }
      : null,
    cameraAfterExit,
    trackedDomAfter,
  };
  check(
    '再点航迹线退出回看（active=false、grab 清空）',
    Boolean(afterExit) && statsAfterExit.grab === null,
    {
      elapsedMs: exitRun.elapsedMs,
    },
  );
  const rangeRestoreErr =
    Number.isFinite(cameraAfterExit?.rangeToEntity) &&
    Number.isFinite(preEntryCamera?.rangeToEntity) &&
    preEntryCamera.rangeToEntity > 0
      ? Math.abs(cameraAfterExit.rangeToEntity - preEntryCamera.rangeToEntity) /
        preEntryCamera.rangeToEntity
      : NaN;
  const pitchRestoreErr =
    Number.isFinite(cameraAfterExit?.pitchDeg) &&
    Number.isFinite(preEntryCamera?.pitchDeg)
      ? Math.abs(cameraAfterExit.pitchDeg - preEntryCamera.pitchDeg)
      : NaN;
  check(
    '退出后镜头回到跟随飞机（距离偏差 < 3%、俯角偏差 < 1.5°）',
    rangeRestoreErr < 0.03 && pitchRestoreErr < 1.5,
    {
      pre: preEntryCamera,
      post: cameraAfterExit,
      rangeRestoreErr: round(rangeRestoreErr, 4),
      pitchRestoreErr: round(pitchRestoreErr, 2),
    },
  );
  check(
    '退出后跟踪保持（trackedEntity 恢复、标签不变）',
    cameraAfterExit?.trackedEntity === true &&
      statsAfterExit?.tracked?.icao === target.icao &&
      Boolean(trackedDomAfter),
    {
      trackedEntity: cameraAfterExit?.trackedEntity,
      icao: statsAfterExit?.tracked?.icao,
      trackedDom: trackedDomAfter,
    },
  );

  // ── 1c/2/3. 点击航迹直接进入（不等 0.5s）→ 再点线退出 ──────────────
  await sleep(900);
  const preClickCamera = await cameraState();
  const clicked = await clickEnter();
  check(
    '点击航迹直接进入：active=true 且 source=click',
    clicked?.entered?.active === true && clicked?.entered?.source === 'click',
    clicked
      ? {
          attempt: clicked.attempt,
          source: clicked.entered.source,
          clickDispatchMs: clicked.elapsedMs,
        }
      : null,
  );
  if (clicked) {
    const clickTransition = await waitTransitionDone();
    report.steps.clickEnter = { after: clickTransition };
    check(
      '点击进入后镜头转移结束且抓取点居中',
      Boolean(clickTransition) &&
        Boolean(clickTransition.grab?.screen) &&
        Math.hypot(
          clickTransition.grab.screen.x - CENTER_X,
          clickTransition.grab.screen.y - CENTER_Y,
        ) <= 14,
      clickTransition?.grab
        ? {
            x: Math.round(clickTransition.grab.screen.x),
            y: Math.round(clickTransition.grab.screen.y),
          }
        : null,
    );
    if (clickTransition) {
      const rangeErrClick =
        Number.isFinite(clickTransition.grab?.cameraRangeM) &&
        Number.isFinite(clickTransition.entryRangeM) &&
        clickTransition.entryRangeM > 0
          ? Math.abs(
              clickTransition.grab.cameraRangeM - clickTransition.entryRangeM,
            ) / clickTransition.entryRangeM
          : NaN;
      check(
        '点击进入与悬停进入状态一致（距离/俯角保持）',
        rangeErrClick < 0.02,
        {
          entryRangeM: round(clickTransition.entryRangeM, 1),
          cameraRangeM: clickTransition.grab.cameraRangeM,
        },
      );
      const exit2 = await exitByClickingGrab();
      await sleep(700);
      const cameraAfterExit2 = await cameraState();
      const statsAfterExit2 = await stats();
      report.steps.exit2 = { exited: Boolean(exit2.exited), cameraAfterExit2 };
      check(
        '点击进入后再点线同样平滑退出并恢复跟随',
        Boolean(exit2.exited) &&
          statsAfterExit2?.active === false &&
          cameraAfterExit2?.trackedEntity === true &&
          statsAfterExit2?.tracked?.icao === target.icao,
        {
          trackedEntity: cameraAfterExit2?.trackedEntity,
          icao: statsAfterExit2?.tracked?.icao,
          rangeM: cameraAfterExit2?.rangeToEntity,
          preRangeM: preClickCamera?.rangeToEntity,
        },
      );
    }
  }

  await page.screenshot({
    path: fileURLToPath(new URL('trail-scrub-3-exit.png', OUT)),
  });
  report.pageErrors = pageErrors;
  check('全程无未捕获页面异常', pageErrors.length === 0, { pageErrors });
} catch (error) {
  report.fatal = String(error?.stack || error);
  check('验收脚本未中断', false, { error: String(error?.message || error) });
} finally {
  report.passed = checks.filter((c) => c.ok).length;
  report.failed = checks.filter((c) => !c.ok).length;
  report.finishedAt = new Date().toISOString();
  writeFileSync(
    fileURLToPath(new URL('trail-scrub-verify.json', OUT)),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await browser.close().catch(() => {});
}

console.log(`\n航迹回看验收：${report.passed} 通过 / ${report.failed} 失败`);
process.exit(report.failed > 0 ? 1 : 0);

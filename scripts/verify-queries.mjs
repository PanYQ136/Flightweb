/**
 * H 组查询接口验收（12 项契约）。
 * 用法：node scripts/verify-queries.mjs [url]
 * 前置：页面需带 ?verify=1（暴露 window.__flights / window.__viewer）。
 */
import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';

const projectRoot = new URL('..', import.meta.url);
const require = createRequire(new URL('package.json', projectRoot));
const puppeteer = require('puppeteer-core');

const { executablePath: EXEC } = resolveChromeExecutable();
const URL0 = process.argv[2] || 'http://127.0.0.1:4312/?verify=1';
const OUT = new URL('_logs/', projectRoot);
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: 'shell',
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
  ],
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  { timeout: 240_000, polling: 1000 },
);

const result = await page.evaluate(() => {
  const f = window.__flights;
  const v = window.__viewer;
  if (!f) return { error: 'window.__flights missing (need ?verify=1)' };
  const out = { methods: Object.keys(f).sort(), checks: {} };
  const safe = (fn, fallback = null) => {
    try {
      return fn();
    } catch (error) {
      return { threw: String(error?.message) } ?? fallback;
    }
  };
  const cleanText = (val) => String(val ?? '').trim();

  const stats = safe(() => f.getStats());
  out.checks.getStats = {
    present: typeof f.getStats === 'function',
    count: stats?.count ?? null,
    source: stats?.source ?? null,
    stale: stats?.stale ?? null,
    status: stats?.status ?? null,
  };

  const all = safe(() => f.getAllPositions());
  out.checks.getAllPositions = {
    present: typeof f.getAllPositions === 'function',
    length: Array.isArray(all) ? all.length : null,
    sampleKeys:
      Array.isArray(all) && all.length
        ? Object.keys(all[0]).slice(0, 14)
        : null,
  };

  // P0-4/P2-19/P2-20：2000m 半径在全球视距下必空 → 空数组 .every() 恒真群。
  // 改选"邻域最密"的渲染目标为心（n≤500 的一次 O(n²) 扫描），半径 2000km、
  // 小半径 200km，保证 near 非空；subset 按 icao24 集合判定；范围断言禁止空真。
  const NEAR_R = 2_000_000;
  const SMALL_R = 200_000;
  const pts = (Array.isArray(all) ? all : []).filter((p) => p?.position);
  let center = v.camera.positionWC;
  let bestCount = -1;
  for (let i = 0; i < pts.length; i++) {
    let c = 0;
    for (let j = 0; j < pts.length; j++) {
      if (i === j) continue;
      if (
        globalThis.Cesium.Cartesian3.distance(
          pts[i].position,
          pts[j].position,
        ) <= NEAR_R
      )
        c++;
    }
    if (c > bestCount) {
      bestCount = c;
      center = pts[i].position;
    }
  }
  // includeHidden：全球视距下 billboard 被地平线/显示_floor 隐藏，但目标已加载；
  // 邻近查询的membership选项正是为此存在（queries.js aircraftIncludedInNearby）。
  const near = safe(() =>
    f.getNearby(center, NEAR_R, 50, { includeHidden: true }),
  );
  const nearDistances = Array.isArray(near) ? near.map((r) => r.distance) : [];
  const nearIds = new Set(
    (Array.isArray(near) ? near : []).map((r) => r.id ?? r.icao24),
  );
  const nearSmall = safe(() =>
    f.getNearby(center, SMALL_R, 50, { includeHidden: true }),
  );
  out.checks.getNearby = {
    present: typeof f.getNearby === 'function',
    length: Array.isArray(near) ? near.length : null,
    sampleKeys:
      Array.isArray(near) && near.length ? Object.keys(near[0]) : null,
    distancesFinite:
      nearDistances.length > 0
        ? nearDistances.every((d) => Number.isFinite(d))
        : null,
    distancesAscending: nearDistances.every(
      (d, i) => i === 0 || d >= nearDistances[i - 1],
    ),
    withinRange: nearDistances.every((d) => d <= NEAR_R),
    smallRangeSubset:
      Array.isArray(nearSmall) && Array.isArray(near) && near.length > 0
        ? nearSmall.length <= near.length &&
          nearSmall.every((r) => nearIds.has(r.id ?? r.icao24))
        : null,
    sampleDistances: nearDistances.slice(0, 5).map((d) => Math.round(d)),
  };

  const sampleId =
    Array.isArray(all) && all[0] ? (all[0].id ?? all[0].icao24) : null;
  out.sampleId = sampleId;
  out.checks.hasContact = {
    present: typeof f.hasContact === 'function',
    hit: sampleId ? f.hasContact(sampleId) : null,
    miss: safe(() => f.hasContact('zzzzzz')),
  };

  // 从当前快照确定性选取真实查询样本（不硬编码 UAL/'A'，不使用随机/时间）：
  // getAllPositions 暴露 id/label/registration（无 callsign），
  // getNearby 暴露 icao24/callsign（无 registration）。按优先级选择：
  // 1) near.callsign；2) all.registration；3) all.id；4) near.icao24。
  const nearArr = Array.isArray(near) ? near : [];
  const allArr = Array.isArray(all) ? all : [];
  const nearWithCallsign = nearArr.find((r) => cleanText(r?.callsign));
  const allWithReg = allArr.find((r) => cleanText(r?.registration));
  const allWithId = allArr.find((r) => cleanText(r?.id ?? r?.icao24));
  const nearWithId = nearArr.find((r) => cleanText(r?.icao24 ?? r?.id));

  let query = null;
  let querySourceField = null;
  let sampleCallsign = null;
  let sampleRegistration = null;
  let querySampleId = null;

  if (nearWithCallsign) {
    query = cleanText(nearWithCallsign.callsign);
    querySourceField = 'getNearby.callsign';
    sampleCallsign = query;
    querySampleId =
      cleanText(nearWithCallsign.icao24 ?? nearWithCallsign.id) || null;
  } else if (allWithReg) {
    query = cleanText(allWithReg.registration);
    querySourceField = 'getAllPositions.registration';
    sampleRegistration = query;
    querySampleId = cleanText(allWithReg.id ?? allWithReg.icao24) || null;
  } else if (allWithId) {
    query = cleanText(allWithId.id ?? allWithId.icao24);
    querySourceField = 'getAllPositions.id';
    querySampleId = query;
  } else if (nearWithId) {
    query = cleanText(nearWithId.icao24 ?? nearWithId.id);
    querySourceField = 'getNearby.icao24';
    querySampleId = query;
  }

  const candidateQuery = query;
  const q = query ? safe(() => f.findByQuery(query)) : null;
  out.checks.findByQuery = {
    present: typeof f.findByQuery === 'function',
    query,
    sourceField: querySourceField,
    sampleId: querySampleId,
    callsign: sampleCallsign,
    registration: sampleRegistration,
    kind: Array.isArray(q) ? 'array' : typeof q,
    keys: q && !Array.isArray(q) ? Object.keys(q).length : null,
    matchedId: q && !Array.isArray(q) ? (q.icao24 ?? null) : null,
    miss: safe(() => f.findByQuery('@@@')),
    reason: query
      ? q
        ? null
        : `findByQuery(${JSON.stringify(query)}) returned null`
      : 'no queryable contact (callsign/registration/icao24) in current snapshot',
  };

  // R5：候选列表必须存在、受 limit 约束、无重复，且首选与 findByQuery 一致。
  // 使用与 findByQuery 相同的真实样本查询词，保证非空且首选一致。
  const cands = candidateQuery
    ? safe(() => f.findCandidates?.(candidateQuery, { limit: 8 }))
    : [];
  const singleId = q && !Array.isArray(q) ? q.icao24 : null;
  out.checks.findCandidates = {
    present: typeof f.findCandidates === 'function',
    query: candidateQuery,
    sourceField: querySourceField,
    sampleId: querySampleId,
    callsign: sampleCallsign,
    registration: sampleRegistration,
    isArray: Array.isArray(cands),
    length: Array.isArray(cands) ? cands.length : null,
    withinLimit: Array.isArray(cands) ? cands.length <= 8 : null,
    unique:
      Array.isArray(cands) && cands.length
        ? new Set(cands.map((c) => c?.icao24)).size === cands.length
        : null,
    bestMatchesFindByQuery:
      Array.isArray(cands) && cands.length && singleId
        ? cands[0]?.icao24 === singleId
        : null,
    reason: candidateQuery
      ? Array.isArray(cands) && cands.length > 0
        ? null
        : `findCandidates(${JSON.stringify(candidateQuery)}, { limit: 8 }) returned empty`
      : 'no queryable contact (callsign/registration/icao24) in current snapshot',
  };

  const params = safe(() => f.getParams());
  out.checks.getParams = {
    present: typeof f.getParams === 'function',
    keys: params ? Object.keys(params) : null,
  };

  const det = safe(() => f.getDetectableObjects());
  out.checks.getDetectableObjects = {
    present: typeof f.getDetectableObjects === 'function',
    length: Array.isArray(det) ? det.length : null,
    sampleKeys: Array.isArray(det) && det.length ? Object.keys(det[0]) : null,
  };

  out.checks.mapAnalystRecord = {
    present: typeof f.mapAnalystRecord === 'function',
    sample: sampleId ? safe(() => typeof f.mapAnalystRecord(sampleId)) : null,
  };
  out.checks.getAnalystRecords = {
    present: typeof f.getAnalystRecords === 'function',
    sample: safe(() => {
      const r = f.getAnalystRecords();
      return Array.isArray(r) ? r.length : typeof r;
    }),
  };
  return out;
});

/* 跟随状态查询契约：先建立跟随，再停止，前后各取一次。 */
const sampleId = result?.sampleId;
const follow = { sampleId };
if (sampleId) {
  follow.before = await page.evaluate(async (id) => {
    const f = window.__flights;
    if (typeof f.trackById === 'function') f.trackById(id);
    await new Promise((r) => setTimeout(r, 800));
    const info = f.getTrackedInfo?.();
    const subject = f.getTrackedSubject?.();
    return {
      trackedInfo: info?.icao24 ?? info?.id ?? null,
      trackedSubject: subject?.icao24 ?? subject?.id ?? null,
      infoKeys: info ? Object.keys(info).length : null,
    };
  }, sampleId);

  follow.afterStop = await page.evaluate(async () => {
    const f = window.__flights;
    if (typeof f.stopTracking === 'function') f.stopTracking();
    await new Promise((r) => setTimeout(r, 500));
    return {
      trackedInfo: f.getTrackedInfo?.() ?? null,
      trackedSubject: f.getTrackedSubject?.() ?? null,
    };
  });
}
result.follow = follow;

await browser.close();
writeFileSync(
  new URL('h-queries.json', OUT),
  JSON.stringify({ url: URL0, ...result }, null, 2),
  'utf8',
);
console.log(JSON.stringify({ url: URL0, ...result }, null, 2));

/* H1 真断言：距离必须有限、升序、不超 range，小 range 返回子集。 */
const g = result?.checks?.getNearby;
const c = result?.checks?.findCandidates;
const qCheck = result?.checks?.findByQuery;
const assertions = [
  { name: 'getNearby.present', ok: g?.present === true },
  { name: 'getNearby.nonEmpty', ok: g?.length != null && g.length > 0 },
  { name: 'getNearby.distancesFinite', ok: g?.distancesFinite === true },
  { name: 'getNearby.distancesAscending', ok: g?.distancesAscending === true },
  { name: 'getNearby.withinRange', ok: g?.withinRange === true },
  { name: 'getNearby.smallRangeSubset', ok: g?.smallRangeSubset === true },
  { name: 'findCandidates.present', ok: c?.present === true },
  { name: 'findCandidates.isArray', ok: c?.isArray === true },
  {
    name: 'findCandidates.nonEmpty',
    ok: c?.length != null && c.length > 0,
    reason: c?.reason ?? qCheck?.reason ?? null,
  },
  { name: 'findCandidates.withinLimit', ok: c?.withinLimit === true },
  { name: 'findCandidates.unique', ok: c?.unique === true },
  {
    name: 'findCandidates.bestMatchesFindByQuery',
    ok: c?.bestMatchesFindByQuery === true,
    reason: c?.reason ?? qCheck?.reason ?? null,
  },
];
const failedItems = assertions.filter((a) => !a.ok);
const failed = failedItems.length;
console.log(
  JSON.stringify({
    gate: 'h-queries',
    assertions: assertions.length,
    failed,
    ...(failed > 0 ? { failures: failedItems } : {}),
  }),
);
if (failed > 0) process.exitCode = 1;

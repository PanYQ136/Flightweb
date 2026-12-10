/**
 * ego(lite) H 组查询接口验收（12 项契约）。
 * 与 verify-queries.mjs 判定逻辑逐字一致，仅把 puppeteer 驱动换成 ego page API。
 * 走 `node scripts/run-ego.mjs scripts/verify-queries-ego.mjs`，不是 plain node。
 */
const ROOT =
  (globalThis.__EGO_PROJECT_ROOT || process.cwd()).replaceAll('\\', '/') + '/';
const URL0 = (
  globalThis.__EGO_PARAMS?.[0] ||
  process.env.EGO_VERIFY_BASE ||
  'http://127.0.0.1:4320/'
).replace(/\/$/, '');
const TARGET = `${URL0}/?verify=1`;

const task = await taskSpace('flight-web queries verify');
const page = (await task.pages())[0];

await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForFunction(
  () =>
    Number(
      document.querySelector('#flight-status [data-field="count"]')
        ?.textContent || 0,
    ) > 0,
  undefined,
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

  const q = safe(() => f.findByQuery('UAL'));
  out.checks.findByQuery = {
    present: typeof f.findByQuery === 'function',
    kind: Array.isArray(q) ? 'array' : typeof q,
    keys: q && !Array.isArray(q) ? Object.keys(q).length : null,
    miss: safe(() => f.findByQuery('@@@')),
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

try {
  const fs = await import('node:fs/promises');
  await fs.mkdir(ROOT + '_logs', { recursive: true });
  await fs.writeFile(
    ROOT + '_logs/h-queries.json',
    JSON.stringify({ url: URL0, ...result }, null, 2),
    'utf8',
  );
} catch (e) {
  console.log('WARN log write: ' + String(e?.message));
}
console.log(JSON.stringify({ url: URL0, ...result }, null, 2));

/* H1 真断言：距离必须有限、升序、不超 range，小 range 返回子集。 */
const g = result?.checks?.getNearby;
const assertions = [
  g?.present === true,
  g?.length != null && g.length > 0,
  g?.distancesFinite === true,
  g?.distancesAscending === true,
  g?.withinRange === true,
  g?.smallRangeSubset === true,
];
const failed = assertions.filter((ok) => !ok).length;
console.log(
  JSON.stringify({ gate: 'h-queries', assertions: assertions.length, failed }),
);
await task.finish({ keep: [] }).catch(() => {});
process.exit(result?.error || failed > 0 ? 1 : 0);

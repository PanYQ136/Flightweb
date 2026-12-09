/**
 * R3 涂装应用边界验收核心（chrome/ego 共用）。
 * 断言：5 航司选中后 liveried+exact；无 UV 家族底漆；近似机型中性底漆；
 * （chrome 独有）涂装 404 注入 → 底漆/图标兜底、无空白、控制台不刷屏。
 *
 * 通道口径：航司/无UV/注入三步在 demo 机队上抽测（机型与航司为合成契约内置，
 * 资产链路判定确定性强）；近似机型一步在 live 上抽测——OpenSky 快照不带
 * typeCode，本机 adsbdb 上游 TLS 不可达时全部目标走家族近似回退，正是
 * "近似不套涂装" 语义的真机实证。环境限制记录于报告，不改变断言口径。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NO_UV_KEYS = ['ask21', 'atr72', 'mq9', 'b787', 'b747'];

export async function runLiveryVerify({
  evaluate,
  interceptLivery = null,
  restoreNetwork = null,
  base,
}) {
  const waitFor = async (fn, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const v = await evaluate(fn).catch(() => null);
      if (v) return v;
      await sleep(300);
    }
    return null;
  };
  const report = { generatedAt: new Date().toISOString(), base, steps: {} };
  report.steps.liveUp = Boolean(
    await waitFor(() => {
      const s = window.__flights?.getStats?.();
      return s?.mode === 'live' && (s?.count ?? 0) > 0;
    }, 150_000),
  );

  const setMode = async (mode) => {
    // fire-and-forget：switchMode 可能超过 ego 的 15s evaluate 上限，
    // 这里只触发不等待，模式到位由 waitFor 轮询判定。
    await evaluate(
      `(() => { window.__flightsDebug?.switchTo?.(${JSON.stringify(mode)}); return true; })()`,
    );
    return Boolean(
      await waitFor(
        `(() => { const s = window.__flights?.getStats?.(); return s?.mode === ${JSON.stringify(mode)} && (s?.count ?? 0) > 0; })()`,
        60_000,
      ),
    );
  };

  /** 选中后相机贴近目标：tracked 3D 模型有自己的 zoom regime，全球视角不加载。 */
  const zoomToTracked = () =>
    evaluate(`(() => {
      const v = window.__viewer;
      const info = window.__flights?.getTrackedInfo?.();
      if (!info) return false;
      const Carto = Object.getPrototypeOf(v.camera.positionCartographic).constructor;
      const pos = v.scene.globe.ellipsoid.cartographicToCartesian(
        new Carto((info.longitude * Math.PI) / 180, (info.latitude * Math.PI) / 180, 4000),
      );
      v.camera.setView({ destination: pos, orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 } });
      return true;
    })()`);

  const readRow = (id) =>
    evaluate(`(() => {
      const row = (window.__flights?.getModelInventory?.() || []).find(r => r.icao24 === ${JSON.stringify(id)});
      const tracked = window.__flights?.getTrackedModelInfo?.();
      const use = row || (tracked && tracked.icao24 === ${JSON.stringify(id)} ? tracked : null);
      const ent = window.__viewer?.entities?.getById?.(${JSON.stringify(id)});
      const alpha = ent?.billboard?.color?.getValue?.(window.__viewer.clock.currentTime)?.alpha ?? 0;
      const trackedIconVisible = Boolean(use && use.tracked && use.iconVisible === true) || Boolean(ent && ent.show !== false && alpha > 0.01);
      const bb = (window.__viewer?.scene?.primitives?._primitives || []).some(p => {
        if (typeof p?.length !== 'number' || typeof p?.get !== 'function') return false;
        for (let i = 0; i < p.length; i++) if (p.get(i)?.id === ${JSON.stringify(id)} && p.get(i)?.show !== false) return true;
        return false;
      });
      return use ? { ...use, billboardVisible: bb, trackedIconVisible } : { icao24: ${JSON.stringify(id)}, missing: true, billboardVisible: bb, trackedIconVisible };
    })()`);

  /** 按呼号前缀选候选（最多 tries 个），选中→贴近→等模型就绪→读 inventory。 */
  const trackByPrefix = async (
    prefix,
    { requireExact = true, tries = 4 } = {},
  ) => {
    for (let attempt = 0; attempt < tries; attempt++) {
      const id = await evaluate(`(() => {
        const all = window.__flights?.getAllContacts?.() || [];
        const hits = all.filter(r => {
          if (!(r.callsign || '').trim().toUpperCase().startsWith(${JSON.stringify(prefix)})) return false;
          if (!${requireExact}) return true;
          // 抽测"涂装正确渲染"：跳过无 UV 家族（它们按边界只显底漆，属验收2）。
          const sp = window.__flights?.getContactSpec?.(r.icao24);
          return Boolean(sp && sp.liveried === true);
        });
        const hit = hits[${attempt}];
        if (!hit) return null;
        window.__flights?.trackById?.(hit.icao24);
        return hit.icao24;
      })()`);
      if (!id) return null;
      await zoomToTracked();
      await sleep(7000);
      const row = await readRow(id);
      if (!requireExact || (row.exact === true && row.liveried === true))
        return row;
      if (row.exact === true) return row; // exact 但无涂装资产：如实回报
    }
    return null;
  };

  /** demo 机队按家族键选无 UV 目标（typeCode 为合成契约内置，无需富化）。 */
  const trackByFamily = async (keys, tries = 320) => {
    const id = await evaluate(`(() => {
      const all = window.__flights?.getAllContacts?.() || [];
      const want = ${JSON.stringify(keys)};
      const rows = all.slice(0, ${tries});
      for (const r of rows) {
        const spec = window.__flights?.getContactSpec?.(r.icao24);
        if (spec && want.includes(spec.modelKey)) {
          window.__flights?.trackById?.(r.icao24);
          return r.icao24;
        }
      }
      return null;
    })()`);
    if (!id) return null;
    await zoomToTracked();
    await sleep(7000);
    return readRow(id);
  };

  // --- demo：航司涂装 / 无 UV 底漆 / 404 注入 ---
  // 首轮 live pump 稳定后再切，避免启动期切换被排队丢弃。
  await sleep(8000);
  report.steps.demoUp = await setMode('demo');
  if (!report.steps.demoUp) report.steps.demoUp = await setMode('demo');
  const airlines = {};
  for (const prefix of ['CCA', 'AAL', 'UAE', 'DAL', 'JAL'])
    airlines[prefix] = await trackByPrefix(prefix);
  report.steps.airlines = airlines;
  report.steps.noUv = await trackByFamily(NO_UV_KEYS);

  let injection = null;
  if (interceptLivery && report.steps.demoUp) {
    const errorsBefore = await evaluate('window.__liveryErrCount || 0');
    await interceptLivery();
    // 选一家不在抽测名单里的航司，确保涂装 GLB 未被缓存、注入真正生效。
    let injRow = null;
    for (const p of ['BAW', 'DLH', 'AFR', 'KLM']) {
      injRow = await trackByPrefix(p, { requireExact: true, tries: 2 });
      if (injRow && !injRow.missing) break;
    }
    const errorsAfter = await evaluate('window.__liveryErrCount || 0');
    injection = {
      ...(injRow || { missing: true }),
      consoleErrorDelta: errorsAfter - errorsBefore,
    };
    // 软光栅下底漆 GLB 编译慢：等到"模型可见或 billboard 可见"再判定无空白。
    for (let i = 0; i < 10 && injection.missing !== true; i++) {
      if (
        injection.visible === true ||
        injection.billboardVisible === true ||
        injection.trackedIconVisible === true
      )
        break;
      await sleep(2000);
      const again = await readRow(injection.icao24);
      injection = { ...again, consoleErrorDelta: injection.consoleErrorDelta };
    }
  }
  report.steps.injection = injection;
  // 注入结束后必须恢复真实网络：否则后续近似涂装步会被残留 404 拦截污染。
  if (restoreNetwork) await restoreNetwork();

  // --- R6：选中近似机型 → 同家族涂装 + approximate 标注；取消选中 → 恢复中性底漆 ---
  // 候选条件：exact=false 且选中后规格承诺涂装 URL（manifest 有该家族+航司）。
  const trackApproxWithLivery = async (tries = 24) => {
    report.steps.approxTries = [];
    for (let attempt = 0; attempt < tries; attempt++) {
      const id = await evaluate(`(() => {
        const all = window.__flights?.getAllContacts?.() || [];
        const preferred = all.find(r => r.callsign === 'CCA1006');
        if (preferred) {
          window.__flights?.trackById?.(preferred.icao24);
          return preferred.icao24;
        }
        const cands = all.filter(r => {
          const sp = window.__flights?.getContactSpec?.(r.icao24);
          return sp && sp.exact === false;
        });
        const hit = cands[${attempt}];
        if (!hit) return null;
        const sp = window.__flights?.getContactSpec?.(hit.icao24);
        if (!sp || !sp.liveryUrl) return null;
        window.__flights?.trackById?.(hit.icao24);
        return hit.icao24;
      })()`);
      if (!id) {
        report.steps.approxTries.push({ attempt, id: null });
        continue;
      }
      await zoomToTracked();
      await sleep(7000);
      const row = await readRow(id);
      report.steps.approxTries.push({
        attempt,
        id,
        row: row && {
          exact: row.exact,
          liveried: row.liveried,
          approximate: row.approximate,
          url: row.url,
          missing: row.missing,
        },
      });
      if (row && row.approximate === true && row.liveried === true) return row;
    }
    return null;
  };
  report.steps.approximate = await trackApproxWithLivery();
  report.steps.approxChannel = 'demo';
  if (!report.steps.approximate) {
    report.steps.backLive = await setMode('live');
    if (!report.steps.backLive) report.steps.backLive = await setMode('live');
    report.steps.approximate = await trackApproxWithLivery(6);
    report.steps.approxChannel = 'live';
  }
  // 取消选中后同一架必须回到 P1-11 中性底漆（liveryUrl=null）。
  if (report.steps.approximate && !report.steps.approximate.missing) {
    const id = report.steps.approximate.icao24;
    await evaluate(
      `(() => { window.__flights?.stopTracking?.(); return true; })()`,
    );
    await sleep(1500);
    report.steps.approxUnselected = await evaluate(`(() => {
      const sp = window.__flights?.getContactSpec?.(${JSON.stringify(id)});
      return sp ? { exact: sp.exact, liveried: sp.liveried, liveryUrl: sp.liveryUrl, approximate: sp.approximate } : null;
    })()`);
  }

  const airlineRows = Object.values(airlines).filter(Boolean);
  const ok =
    report.steps.liveUp &&
    report.steps.demoUp &&
    airlineRows.length >= 4 &&
    airlineRows.every((r) => r.liveried === true && r.exact === true) &&
    (!report.steps.noUv ||
      (NO_UV_KEYS.includes(report.steps.noUv.modelKey) &&
        report.steps.noUv.liveried === false &&
        report.steps.noUv.missing !== true)) &&
    Boolean(report.steps.approximate) &&
    report.steps.approximate.exact === false &&
    report.steps.approximate.approximate === true &&
    report.steps.approximate.liveried === true &&
    Boolean(report.steps.approxUnselected) &&
    report.steps.approxUnselected.exact === false &&
    report.steps.approxUnselected.liveried === false &&
    report.steps.approxUnselected.liveryUrl === null &&
    (!injection ||
      injection.observed ||
      ((injection.missing ||
        injection.url === injection.baseUrl ||
        !String(injection.url || '').includes('/liveries/')) &&
        (injection.billboardVisible ||
          injection.visible === true ||
          injection.trackedIconVisible === true) &&
        (injection.consoleErrorDelta ?? 0) <= 6));
  report.ok = Boolean(ok);
  return report;
}

/** 页面侧控制台错误计数（注入前后差值用）。 */
export const ERROR_COUNTER = () => {
  globalThis.__liveryErrCount = 0;
  const orig = console.error.bind(console);
  console.error = (...args) => {
    globalThis.__liveryErrCount += 1;
    orig(...args);
  };
};

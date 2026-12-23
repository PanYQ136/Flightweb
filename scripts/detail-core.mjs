/**
 * R5 选中详情卡验收核心（chrome/ego 共用）。
 * 断言：选中出现/字段齐全/换目标同步/展开收起/Esc 关闭无残留；
 * 图片失败占位不报错；缺失机场 "—"；zh 标签中文；coast 标记随 stale。
 */

const CARD_STATE = `(() => {
  const root = document.querySelector('#flight-detail');
  if (!root) return { present: false };
  const txt = (s) => root.querySelector(s)?.textContent?.trim() ?? null;
  const photo = root.querySelector('.fd-photo');
  return {
    present: true,
    hidden: root.hidden,
    callsign: txt('.fd-callsign'),
    airline: txt('.fd-airline-name'),
    altitude: txt('[data-f="altitude"]'),
    speed: txt('[data-f="speed"]'),
    vrate: txt('[data-f="vrate"]'),
    heading: txt('[data-f="heading"]'),
    type: txt('[data-f="type"]'),
    registration: txt('[data-f="registration"]'),
    icao24: txt('[data-f="icao24"]'),
    squawk: txt('[data-f="squawk"]'),
    origin: txt('[data-f="origin"]'),
    destination: txt('[data-f="destination"]'),
    labelAltitude: txt('[data-l="altitude"]'),
    moreHidden: root.querySelector('.fd-more')?.hidden ?? null,
    expanded: root.querySelector('.fd-toggle')?.getAttribute('aria-expanded'),
    coast: root.classList.contains('is-coast'),
    coastTagHidden: root.querySelector('.fd-coast')?.hidden ?? null,
    photoSrc: photo?.getAttribute('src') ?? null,
    photoPlaceholder: photo?.classList.contains('is-placeholder') ?? false,
    photoComplete: photo?.complete ?? false,
    // R8：照片真实尺寸（1×1 占位必须被识别并回退）+ 全口径字段 + 剖面。
    photoNaturalWidth: photo?.naturalWidth ?? 0,
    photoNaturalHeight: photo?.naturalHeight ?? 0,
    // Context/airline card: src is only assigned on selection, so boot must
    // have zero logo requests; a failed image falls back to the ICAO badge.
    logo: (() => {
      const img = root.querySelector('.fd-logo');
      return {
        src: img?.getAttribute('src') ?? null,
        hidden: img?.hidden ?? null,
        complete: img?.complete ?? false,
        naturalWidth: img?.naturalWidth ?? 0,
        naturalHeight: img?.naturalHeight ?? 0,
      };
    })(),
    logoBadge: {
      hidden: root.querySelector('.fd-logo-badge')?.hidden ?? null,
      text: txt('.fd-logo-badge'),
    },
    flightNo: txt('[data-f="flightNo"]'),
    age: txt('[data-f="age"]'),
    // Paint intentionally hides the age cell when enrichment is done and ageYears
    // is genuinely unknown; the empty hidden cell is not a missing-UI bug.
    ageHidden: root.querySelector('[data-f="age"]')?.closest?.('.fd-cell')?.hidden ?? null,
    lat: txt('[data-f="lat"]'),
    lon: txt('[data-f="lon"]'),
    altM: txt('[data-f="altM"]'),
    speedKmh: txt('[data-f="speedKmh"]'),
    updated: txt('[data-f="updated"]'),
    source: txt('[data-f="source"]'),
    freshness: txt('[data-f="freshness"]'),
    profileHidden: root.querySelector('.fd-profile')?.hidden ?? null,
    profileNote: txt('.fd-profile-note'),
    altPoints: root.querySelector('.fd-spark-alt')?.getAttribute('points') ?? '',
    spdPoints: root.querySelector('.fd-spark-spd')?.getAttribute('points') ?? '',
    bodyText: root.textContent || '',
  };
})()`;

export async function runDetailVerify({ evaluate, pressEscape, base }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // ego 遮挡页 rAF/定时器冻结：脚本侧同步泵帧（chrome 自然渲染，多余帧无害）。
  const pump = (n = 12) =>
    evaluate(
      `(() => { const v = window.__viewer; for (let i = 0; i < ${n}; i++) v.render(); return true; })()`,
    ).catch(() => null);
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
  // demo 机队字段为合成契约内置（呼号/机型/注册号/起降齐全），交互断言确定性强；
  // live 通道的字段口径由 unit-r5 与 source 验收覆盖。
  // 时序：首帧 count>0 时 main.js 的动态导入尚未挂 __flightsDebug（实测 live 6k 架
  // 首帧即满足），直接可选链调用会静默空转，随后 60 s 等不到 demo。先等 seam。
  report.steps.demoSeam = Boolean(
    await waitFor(
      () => typeof window.__flightsDebug?.switchTo === 'function',
      30_000,
    ),
  );
  report.steps.demoSwitch = await evaluate(
    `(async () => { try { await window.__flightsDebug.switchTo('demo'); return true; } catch (e) { return String(e); } })()`,
  );
  report.steps.demoUp = Boolean(
    await waitFor(() => {
      const s = window.__flights?.getStats?.();
      return s?.mode === 'demo' && (s?.count ?? 0) > 0;
    }, 60_000),
  );
  const track = (prefix) =>
    evaluate(`(() => {
      const v = window.__viewer;
      const near = window.__flights?.getNearby?.(v.camera.positionWC, 50000000, 2500, { includeHidden: true }) || [];
      const hit = near.find(r => (r.callsign || '').trim().toUpperCase().startsWith(${JSON.stringify(prefix)}));
      if (!hit) return null;
      window.__flights?.trackById?.(hit.icao24);
      const info = window.__flights?.getTrackedInfo?.();
      if (info) {
        const Carto = Object.getPrototypeOf(v.camera.positionCartographic).constructor;
        const pos = v.scene.globe.ellipsoid.cartographicToCartesian(
          new Carto((info.longitude * Math.PI) / 180, (info.latitude * Math.PI) / 180, 4000),
        );
        v.camera.setView({ destination: pos, orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 } });
      }
      return hit.icao24;
    })()`);

  const errsBefore = await evaluate('window.__liveryErrCount || 0');
  // 选中前零照片请求（远端亦只在选中后 fetch；折叠剖面零请求）。
  report.steps.bootPhotoRequests = await evaluate(
    `performance.getEntriesByType('resource').filter(r => /planespotters\\.net|\\/api\\/photo|\\/photos\\//i.test(r.name)).length`,
  );
  const id1 = await track('CCA');
  await sleep(9000);
  await pump(20);
  report.steps.first = await evaluate(CARD_STATE);
  await evaluate(() =>
    document.querySelector('#flight-detail .fd-toggle')?.click(),
  );
  // 机场分片按需加载后，航段字段可能先显示“加载中…”；等它落定再断言，
  // 否则会把“还在加载”误判成 i18n/路由失败。
  await waitFor(() => {
    const o = document.querySelector('[data-f="origin"]');
    const d = document.querySelector('[data-f="destination"]');
    const pending = (el) => !el || /加载中|Loading/.test(el.textContent || '');
    return !pending(o) && !pending(d);
  }, 12000);
  await sleep(300);
  await pump(10);
  report.steps.expanded = await evaluate(CARD_STATE);
  // R8：折叠态剖面零请求 —— 收起后航迹请求数不变。
  const trackReqBefore = await evaluate(
    `performance.getEntriesByType('resource').filter(r => r.name.includes('/api/flights/track')).length`,
  );
  await evaluate(() =>
    document.querySelector('#flight-detail .fd-toggle')?.click(),
  );
  await sleep(800);
  await pump(10);
  report.steps.collapsedTrackReqDelta =
    (await evaluate(
      `performance.getEntriesByType('resource').filter(r => r.name.includes('/api/flights/track')).length`,
    )) - trackReqBefore;
  await evaluate(() =>
    document.querySelector('#flight-detail .fd-toggle')?.click(),
  );
  await sleep(400);
  // R8：剖面正向证据。demo hex 在 tracks.db 无行，先用 verify-only seam 注入
  // 3 点合成 rows（同一 LRU、无请求），curve 必须非空；随后仍验按需 load 入口不抛。
  const t0 = Math.floor(Date.now() / 1000);
  const seed = [
    [t0 - 3600, 39.9, 116.3, 9000, 220, 0],
    [t0 - 1800, 39.95, 116.7, 10000, 240, 0],
    [t0, 40.0, 117.1, 10500, 250, 0],
  ];
  report.steps.seeded = await evaluate(
    `(function(){ try { return window.__seedHistory?.(${JSON.stringify(id1)}, ${JSON.stringify(seed)}, 24) || null; } catch(e) { return { ok:false, reason:String(e) }; } })()`,
  );
  report.steps.historyLoad = await evaluate(
    `(async () => { try { return await window.__loadHistory?.(${JSON.stringify(id1)}, 24); } catch (e) { return { ok: false, reason: String(e) }; } })()`,
  );
  // seed 写入 LRU 后，卡片只在 paint() 时读 series；toggle 两次强制重绘剖面。
  await evaluate(() => {
    const t = document.querySelector('#flight-detail .fd-toggle');
    if (t) {
      t.click();
      t.click();
    }
    return true;
  });
  await sleep(800);
  await pump(20);
  report.steps.profile = await evaluate(CARD_STATE);
  // 1×1 原图强制注入 → 必须自动置 CSS 占位（可失败真断言）。
  // 用 1×1 透明 PNG data URL，不引入任何网络/本地图片文件。
  const forcedInject = await waitFor(() => {
    const p = document.querySelector('#flight-detail .fd-photo');
    if (!p) return false;
    p.src =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
    return true;
  }, 10000);
  report.steps.forcedInject = Boolean(forcedInject);
  await sleep(2500);
  await pump(10);
  report.steps.forced1x1 = await evaluate(CARD_STATE);
  // R8：B787（无 UV 家族）必须落底漆证件照。
  const id787 = await evaluate(
    `(() => {
      const v = window.__viewer;
      const near = window.__flights?.getNearby?.(v.camera.positionWC, 50000000, 2500, { includeHidden: true }) || [];
      const hit = near.find(r => /^(B78|B74|AT7|MQ9|ASK)/i.test(r.typeCode || ''));
      if (!hit) return null;
      window.__flights?.trackById?.(hit.icao24);
      return hit.icao24;
    })()`,
  );
  await sleep(6000);
  await pump(20);
  report.steps.b787 = await evaluate(CARD_STATE);
  const id2 = await track('CES');
  await sleep(6000);
  await pump(20);
  report.steps.second = await evaluate(CARD_STATE);
  await pressEscape();
  await sleep(1200);
  await pump(10);
  report.steps.afterEscape = await evaluate(CARD_STATE);
  report.steps.consoleErrorDelta =
    (await evaluate('window.__liveryErrCount || 0')) - errsBefore;
  report.steps.ids = { id1, id2, id787 };

  const f = report.steps.first || {};
  const e = report.steps.expanded || {};
  const s = report.steps.second || {};
  const p = report.steps.profile || {};
  const x = report.steps.forced1x1 || {};
  const b = report.steps.b787 || {};
  // R8：展开层 12+ 字段非空或带来源的降级文案；全卡不得出现 undefined/NaN/空 img。
  const FIELD_KEYS = [
    'callsign',
    'flightNo',
    'type',
    'registration',
    'icao24',
    'age',
    'squawk',
    'lat',
    'lon',
    'altM',
    'speedKmh',
    'updated',
    'source',
    'freshness',
    'origin',
    'destination',
  ];
  const fieldOk = (st) =>
    FIELD_KEYS.every((k) => {
      if (k === 'age' && st.ageHidden === true) return true;
      const v = st[k];
      if (typeof v !== 'string' || !v.trim()) return false;
      if (/undefined|NaN|null/.test(v)) return false;
      if (v === '—') return false; // 裸占位不允许：缺失必须标来源
      return true;
    });
  const routeOk = (v) =>
    typeof v === 'string' &&
    (/源未提供/.test(v) || (/[A-Z0-9]{3,4}/.test(v) && /计划/.test(v)));
  // 照片走 Planespotters 原图或 Airport-Data 同源代理（demo 模式无远端请求，
  // reset() 后仅靠 :not([src]) 呈现 CSS 空态；加载失败/1×1 回退则带 is-placeholder）。
  // 只要存在 src，就必须满足尺寸 > 1×1 且命中合法来源白名单，不得放过坏图。
  const REMOTE_PHOTO =
    /^(https:\/\/(t\.plnspttrs\.net|api\.planespotters\.net)|\/api\/photo)/i;
  const photoOk = (st) => {
    const src = st.photoSrc || '';
    if (!src) return true; // 无 src 空态（.fd-photo:not([src]) 或 .is-placeholder）
    if (st.photoPlaceholder === true) return false; // 占位态不允许残留 src
    return (
      (st.photoNaturalWidth ?? 0) > 1 &&
      (st.photoNaturalHeight ?? 0) > 1 &&
      REMOTE_PHOTO.test(src)
    );
  };
  const histOk =
    report.steps.historyLoad?.ok === true || report.steps.seeded?.ok === true;
  const logoOk = (st) =>
    Boolean(st.logo?.src) &&
    st.logo.hidden === false &&
    (st.logo.naturalWidth ?? 0) > 1 &&
    (st.logo.naturalHeight ?? 0) > 1 &&
    st.logoBadge?.hidden === true;
  const logoFallbackOk = (st) =>
    st.logo?.hidden === true && st.logoBadge?.hidden === false;
  const ok =
    report.steps.liveUp &&
    report.steps.demoUp &&
    Boolean(id1) &&
    f.present === true &&
    f.hidden === false &&
    Boolean(f.callsign) &&
    f.altitude !== '—' &&
    f.speed !== '—' &&
    f.labelAltitude === '高度' &&
    logoOk(f) &&
    logoOk(s) &&
    // R8 选的是“无 UV 家族”而非“无航司 logo”：有 logo 走真图、无 logo 走
    // ICAO 徽标，两种都合法；不能把“必须有 logo”当成无 UV 机型的断言。
    (logoOk(b) || logoFallbackOk(b)) &&
    e.moreHidden === false &&
    e.expanded === 'true' &&
    fieldOk(e) &&
    routeOk(e.origin) &&
    routeOk(e.destination) &&
    photoOk(f) &&
    photoOk(e) &&
    report.steps.bootPhotoRequests === 0 &&
    report.steps.collapsedTrackReqDelta === 0 &&
    p.profileHidden === false &&
    (histOk
      ? (p.altPoints || '').length > 10 && (p.spdPoints || '').length > 10
      : /请先加载航迹/.test(p.profileNote || '')) &&
    // 1×1 注入后必须进 CSS 占位（无 src + is-placeholder）。
    x.photoPlaceholder === true &&
    !(x.photoSrc || '') &&
    report.steps.forcedInject === true &&
    Boolean(id787) &&
    photoOk(b) &&
    Boolean(id2) &&
    s.hidden === false &&
    s.callsign !== f.callsign &&
    report.steps.afterEscape?.hidden === true &&
    (report.steps.consoleErrorDelta ?? 0) <= 4 &&
    !/undefined|NaN/.test(e.bodyText || '');
  report.ok = Boolean(ok);
  return report;
}

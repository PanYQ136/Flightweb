/**
 * R9 三控件验收核心（chrome/ego 共用）。
 * 真断言：朝北 heading≈0 且 pitch 保留；定位拒绝/超时/不支持三态中文提示且无未捕获异常；
 * 定位成功相机≈纠偏后设备坐标；视角三态 pitch −90/随高度安全的斜视/跟随（无选中
 * 提示先选且不卡死）；
 * 工具栏独立于 status-head；pagehide 销毁移除 DOM。驱动层泵帧（ego 遮挡页 rAF 冻结）。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RENDER = (n) =>
  `(() => { const v = window.__viewer; for (let i = 0; i < ${n}; i++) { try { v.render(); } catch (e) {} } return v.scene.frameState?.frameNumber ?? null; })()`;

/**
 * 与 src/ui/viewPitch.js 同一几何：地平线只偏离天底 asin(R/(R+h))，
 * 斜视俯仰角离天底 = min(45°, 0.6 × 地平线弧)；Cesium 的 pitch 从水平面量，
 * 故 pitch = −(90° − 离天底角距)。验收脚本不 import 源码模块，故在此复刻。
 */
function expectedObliquePitchDeg(heightM) {
  const R = 6378137;
  const h = Number(heightM) > 0 ? Number(heightM) : 0;
  const horizonDeg = (Math.asin(Math.min(1, R / (R + h))) * 180) / Math.PI;
  return -(90 - Math.min(45, horizonDeg * 0.6));
}

export async function runControlsVerify({ evaluate, base }) {
  const waitFor = async (fn, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await evaluate(RENDER(6)).catch(() => null);
      const v = await evaluate(fn).catch(() => null);
      if (v) return v;
      await sleep(300);
    }
    return null;
  };
  const settle = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) {
      await evaluate(RENDER(12)).catch(() => null);
      await sleep(250);
    }
  };
  const report = { generatedAt: new Date().toISOString(), base, steps: {} };
  report.steps.up = Boolean(
    await waitFor(() => (window.__flights?.getStats?.()?.count ?? 0) > 0),
  );
  // 切 demo 的句柄在 start() 末尾才挂上（verifyMode 下 __flightsDebug / __flightsApp）：
  // live 首帧一到位就调用会落空，误判 demoUp 失败。先等句柄，再切。
  await waitFor(
    () =>
      window.__flightsDebug?.switchTo || window.__flightsApp?.switchTo
        ? true
        : null,
    30_000,
  );
  await evaluate(
    `(() => { (window.__flightsDebug?.switchTo ?? window.__flightsApp?.switchTo)?.('demo'); return true; })()`,
  );
  report.steps.demoUp = Boolean(
    await waitFor(() => window.__flights?.getStats?.()?.mode === 'demo'),
  );
  report.steps.toolbar = await evaluate(`(() => {
    const el = document.querySelector('#map-controls');
    const head = document.querySelector('#flight-status .status-head');
    return {
      exists: Boolean(el),
      inHead: Boolean(el && head && head.contains(el)),
      inContainer: Boolean(el && document.querySelector('#cesiumContainer')?.contains(el)),
      buttons: el ? el.querySelectorAll('button').length : 0,
    };
  })()`);
  // GPU 徽标必须独立于 #map-controls，全名文本 #gpu-label 位于徽标内部。
  report.steps.gpuBadge = await evaluate(`(() => {
    const badge = document.querySelector('#gpu-badge');
    const label = document.querySelector('#gpu-label');
    const controls = document.querySelector('#map-controls');
    return {
      exists: Boolean(badge),
      inContainer: Boolean(badge && document.querySelector('#cesiumContainer')?.contains(badge)),
      inControls: Boolean(badge && controls && controls.contains(badge)),
      labelInside: Boolean(label && badge && badge.contains(label)),
      expanded: badge?.dataset.expanded ?? null,
      ariaExpanded: badge?.getAttribute('aria-expanded') ?? null,
      text: label?.textContent?.trim() || '',
    };
  })()`);

  // 指南针：随相机 heading 实时旋转表盘并按 0°=北顺时针显示读数。
  const compassState = () =>
    evaluate(`(() => {
      const btn = document.querySelector('#mc-north');
      if (!btn) return null;
      const face = btn.querySelector('.mc-compass-face');
      const deg = btn.querySelector('.mc-compass-deg');
      const rect = btn.getBoundingClientRect();
      let rotation = null;
      const tf = face ? getComputedStyle(face).transform : 'none';
      const m = /^matrix\\((.+)\\)$/.exec(tf);
      if (m) {
        const [a, b] = m[1].split(',').map(Number);
        rotation = (Math.atan2(b, a) * 180) / Math.PI;
      }
      return {
        headingAttr: btn.dataset.heading ?? null,
        readout: deg?.textContent ?? '',
        rotation,
        aria: btn.getAttribute('aria-label') || '',
        title: btn.title || '',
        width: rect.width,
        height: rect.height,
      };
    })()`);
  const setCompassHeading = async (deg) => {
    await evaluate(`(() => {
      const c = window.__viewer.camera;
      c.setView({
        destination: c.positionWC,
        orientation: { heading: (${deg} * Math.PI) / 180, pitch: -0.6, roll: 0 },
      });
      return true;
    })()`);
    await evaluate(RENDER(4));
  };
  await setCompassHeading(90);
  report.steps.compass_east = await compassState();
  await setCompassHeading(225);
  report.steps.compass_sw = await compassState();

  // 朝北：先转 heading，再点按钮 → heading≈0、pitch 保留。
  await evaluate(`(() => {
    const v = window.__viewer; const c = v.camera;
    c.setView({ destination: c.positionWC, orientation: { heading: 0.7, pitch: -0.6, roll: 0 } });
    window.__pitchBefore = c.pitch;
    return true;
  })()`);
  await evaluate(
    `(() => { document.querySelector('#mc-north').click(); return true; })()`,
  );
  await settle(6);
  report.steps.north = await evaluate(`(() => {
    const c = window.__viewer.camera;
    return { heading: c.heading, pitch: c.pitch, pitchBefore: window.__pitchBefore };
  })()`);

  // 定位三态 + 成功：stub geolocation，捕获未捕获异常。
  await evaluate(`(() => {
    window.__uncaught = [];
    window.addEventListener('error', (e) => window.__uncaught.push(String(e.message)));
    window.addEventListener('unhandledrejection', (e) => window.__uncaught.push(String(e.reason)));
    window.__geoStub = (mode) => {
      const impl = {
        getCurrentPosition(ok, err) {
          if (mode === 'ok') ok({ coords: { latitude: 39.9, longitude: 116.4, accuracy: 30 } });
          else err({ code: mode === 'denied' ? 1 : mode === 'timeout' ? 3 : 2 });
        },
      };
      Object.defineProperty(navigator, 'geolocation', { value: impl, configurable: true });
    };
    return true;
  })()`);
  const toastText = () =>
    evaluate(
      `(() => { const t = document.querySelector('#map-controls-toast'); return t && !t.hidden ? t.textContent : null; })()`,
    );
  for (const mode of ['denied', 'timeout', 'unavailable']) {
    await evaluate(
      `(() => { window.__geoStub(${JSON.stringify(mode)}); document.querySelector('#mc-locate').click(); return true; })()`,
    );
    await sleep(600);
    report.steps['locate_' + mode] = {
      toast: await toastText(),
      uncaught: await evaluate(`(() => window.__uncaught.slice())()`),
    };
  }
  await evaluate(
    `(() => { window.__geoStub('ok'); document.querySelector('#mc-locate').click(); return true; })()`,
  );
  await settle(8);
  report.steps.locate_ok = await evaluate(`(() => {
    const v = window.__viewer;
    const p = v.camera.positionCartographic;
    return { latDeg: p.latitude * 180 / Math.PI, lonDeg: p.longitude * 180 / Math.PI, toast: (document.querySelector('#map-controls-toast')||{}).textContent };
  })()`);

  // 视角三态：label 表示 ACTIVE view，点击前进一态。
  // 初始 top-down → 第一次点击 oblique → 第二次点击 follow（无选中自动跟最近机）。
  const viewState = () =>
    evaluate(
      `(() => document.querySelector('#mc-view')?.dataset.view ?? null)()`,
    );
  const camPose = () =>
    evaluate(`(() => {
      const c = window.__viewer.camera;
      return {
        pitch: c.pitch * 180 / Math.PI,
        heightM: c.positionCartographic?.height ?? null,
        view: document.querySelector('#mc-view')?.dataset.view ?? null,
      };
    })()`);
  const clickView = async () => {
    await evaluate(
      `(() => { document.querySelector('#mc-view').click(); return true; })()`,
    );
    await settle(6);
  };
  report.steps.view_topdown = await camPose();
  await clickView();
  report.steps.view_oblique = await camPose();
  await clickView();
  report.steps.view_follow_nosel = {
    toast: await toastText(),
    tracked: await evaluate(
      `(() => window.__viewer.trackedEntity?.id ?? null)()`,
    ),
    trackedTag: await evaluate(
      `(() => window.__viewer.trackedEntity?.gevTrackedId ?? null)()`,
    ),
    nextView: await viewState(),
  };
  // 已在 follow → 点击回 top-down → 再进入 oblique → follow，必须复用
  // 同一选中机，而不是重新挑最近机。
  const selected = report.steps.view_follow_nosel.trackedTag?.replace(
    /^flights:/,
    '',
  );
  for (let i = 0; i < 3; i++) await clickView();
  report.steps.view_follow = {
    tracked: await evaluate(
      `(() => window.__viewer.trackedEntity?.id ?? null)()`,
    ),
    trackedTag: await evaluate(
      `(() => window.__viewer.trackedEntity?.gevTrackedId ?? null)()`,
    ),
    selected,
  };

  // 销毁：pagehide（非 persisted）→ 工具栏 DOM 移除、监听解绑。
  await evaluate(
    `(() => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })); return true; })()`,
  );
  await sleep(400);
  report.steps.disposed = await evaluate(
    `(() => !document.querySelector('#map-controls') && !document.querySelector('#gpu-badge'))()`,
  );

  const s = report.steps;
  const zh = (t) => typeof t === 'string' && /[一-鿿]/.test(t);
  const norm360 = (deg) => ((deg % 360) + 360) % 360;
  const nearAngle = (actual, expected) => {
    if (typeof actual !== 'number' || !Number.isFinite(actual)) return false;
    const diff = Math.abs(norm360(actual) - norm360(expected));
    return Math.min(diff, 360 - diff) < 0.5;
  };
  const compassOk = (state, pad, expectedRotation) =>
    Boolean(state) &&
    state.headingAttr === pad &&
    state.readout === `${pad}°` &&
    nearAngle(state.rotation, expectedRotation) &&
    zh(state.aria) &&
    state.aria.includes(`${pad}°`) &&
    zh(state.title) &&
    state.width >= 20 &&
    state.height >= 24;
  // heading 归一化到 [0,2π)：Cesium 朝北可能返回 2π 而非 0。
  const hRaw = s.north?.heading ?? 1;
  const hNorm = ((hRaw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  const northOk = Math.min(hNorm, 2 * Math.PI - hNorm) < 0.01;
  const ok =
    s.up &&
    s.demoUp &&
    s.toolbar?.exists === true &&
    s.toolbar?.inHead === false &&
    s.toolbar?.inContainer === true &&
    s.toolbar?.buttons === 3 &&
    s.gpuBadge?.exists === true &&
    s.gpuBadge?.inContainer === true &&
    s.gpuBadge?.inControls === false &&
    s.gpuBadge?.labelInside === true &&
    s.gpuBadge?.expanded === 'false' &&
    s.gpuBadge?.ariaExpanded === 'false' &&
    typeof s.gpuBadge?.text === 'string' &&
    s.gpuBadge.text.length > 0 &&
    compassOk(s.compass_east, '090', -90) &&
    compassOk(s.compass_sw, '225', -225) &&
    northOk &&
    Math.abs((s.north?.pitch ?? 0) - (s.north?.pitchBefore ?? 1)) < 0.01 &&
    zh(s.locate_denied?.toast) &&
    /拒绝/.test(s.locate_denied?.toast || '') &&
    zh(s.locate_timeout?.toast) &&
    /超时/.test(s.locate_timeout?.toast || '') &&
    zh(s.locate_unavailable?.toast) &&
    (s.locate_denied?.uncaught || []).length === 0 &&
    (s.locate_timeout?.uncaught || []).length === 0 &&
    (s.locate_unavailable?.uncaught || []).length === 0 &&
    Math.abs((s.locate_ok?.latDeg ?? 0) - 39.9) < 0.05 &&
    Math.abs((s.locate_ok?.lonDeg ?? 0) - 116.4) < 0.05 &&
    Math.abs((s.view_topdown?.pitch ?? 0) + 90) < 1 &&
    // 斜视：俯仰角 = min(45°, 0.6 × 地平线弧)，保证视线中心仍落在地球上。
    Math.abs(
      (s.view_oblique?.pitch ?? 0) -
        expectedObliquePitchDeg(s.view_oblique?.heightM),
    ) < 1 &&
    // 未选中：自动跟随屏幕中心最近飞机，且标签/实体都在 follow。
    s.view_follow_nosel?.nextView === 'follow' &&
    typeof s.view_follow_nosel?.trackedTag === 'string' &&
    s.view_follow_nosel.trackedTag.startsWith('flights:') &&
    // 退出再回到 follow：必须复用原选中机。
    typeof s.view_follow?.tracked === 'string' &&
    s.view_follow?.trackedTag === `flights:${s.view_follow?.selected}` &&
    s.disposed === true;
  report.ok = Boolean(ok);
  return report;
}

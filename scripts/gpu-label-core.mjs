/**
 * R11 GPU 型号显示验收核心（chrome/ego 共用）。
 * 真断言：页面可见型号字符串且等于主 context 读数；__GEV_GPU_NAME/分档污染不改变显示；
 * 扩展被禁（expectFallback）时显示中文降级文案，无 undefined/unknown/空白/未捕获异常。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runGpuLabelVerify({
  evaluate,
  base,
  expectFallback = false,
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
  const report = {
    generatedAt: new Date().toISOString(),
    base,
    expectFallback,
    steps: {},
  };
  report.steps.up = Boolean(
    await waitFor(() =>
      Boolean(window.__viewer && window.__renderGpuLabel !== undefined),
    ),
  );
  report.steps.read = await evaluate(`(() => ({
    label: window.__renderGpuLabel ?? null,
    probe: window.__gpuProbe ? window.__gpuProbe() : null,
    text: (document.querySelector('#gpu-label') || {}).textContent || null,
    tempName: globalThis.__GEV_GPU_NAME ?? null,
    tier: globalThis.__GEV_GPU_TIER ?? null,
    uncaught: (window.__uncaught || []).slice(),
  }))()`);
  // 污染临时探测值与分档：显示必须不变（完全解耦）。
  await evaluate(`(() => {
    window.__uncaught = [];
    window.addEventListener('error', (e) => window.__uncaught.push(String(e.message)));
    globalThis.__GEV_GPU_NAME = 'FAKE-INTEGRATED-IGPU';
    globalThis.__GEV_GPU_TIER = 'low';
    return true;
  })()`);
  await sleep(500);
  report.steps.afterPoison = await evaluate(`(() => ({
    text: (document.querySelector('#gpu-label') || {}).textContent || null,
    uncaught: (window.__uncaught || []).slice(),
  }))()`);

  const s = report.steps;
  const text = s.read?.text || '';
  const clean = (t) =>
    Boolean(t) && !/undefined|unknown|null|NaN/.test(t) && t.trim().length > 0;
  const ok =
    s.up &&
    clean(text) &&
    (expectFallback
      ? s.read.label === null && /GPU 型号不可读/.test(text)
      : typeof s.read.label === 'string' &&
        s.read.label.length > 0 &&
        text.includes(s.read.label) &&
        s.read.probe === s.read.label) &&
    clean(s.afterPoison?.text) &&
    s.afterPoison.text === text &&
    !/FAKE-INTEGRATED/.test(s.afterPoison.text || '') &&
    (s.read.uncaught || []).length === 0 &&
    (s.afterPoison.uncaught || []).length === 0;
  report.ok = Boolean(ok);
  return report;
}

/**
 * Runtime probe for the language selector (P2 acceptance evidence).
 *
 * Drives the real built page in a windowed Chromium: asserts the selector
 * exists with every shipped locale, switches locales through the real
 * `change` event, and checks the observable effects (document language,
 * direction, stored choice, select state). Supplementary to the C1–C8 gates;
 * the locale switch has no dedicated verify script because the panel's
 * static labels are intentionally not data-i18n wired yet.
 *
 * Usage: node scripts/probe-locale-switch.mjs http://127.0.0.1:4320/
 */
import puppeteer from 'puppeteer-core';
import { resolveChromeExecutable } from './chrome-exec.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:4320/';
const { executablePath, source } = resolveChromeExecutable();
console.error(`[probe] browser: ${source}`);

const browser = await puppeteer.launch({
  executablePath,
  // Same proven combination as the verify scripts: shell headless renders
  // the scene on SwiftShader, so the probe never depends on a healthy GPU
  // context (locale switching itself is GPU-independent).
  headless: 'shell',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
});

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.error(`[probe] ${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
};

/** Wait until `predicate(page)` returns truthy, or throw after `ms`. */
async function waitFor(page, predicate, ms = 8000, every = 200) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await predicate(page);
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

try {
  // --- Probe 1: selector exists and is fully populated -------------------
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      consoleErrors.push(`[${message.type()}] ${message.text()}`);
    }
  });
  await page.goto(`${BASE}?demo=480&verify=1`, {
    waitUntil: 'domcontentloaded',
  });
  const booted = await waitFor(
    page,
    async (p) =>
      (await p.evaluate(() => window.__flights?.getStats?.()?.count)) > 0,
    20000,
  );
  if (!booted) {
    consoleErrors.push(
      `[probe] scene never reached count>0; readyState=${await page.evaluate(
        () => document.readyState,
      )}`,
    );
  }

  const initial = await page.evaluate(() => {
    const select = document.querySelector('#locale-select');
    return {
      exists: Boolean(select),
      optionCount: select ? select.options.length : 0,
      value: select ? select.value : null,
      lang: document.documentElement.lang,
      dir: document.documentElement.dir,
    };
  });
  record(
    'selector-populated',
    initial.exists &&
      initial.optionCount === 2 &&
      initial.value === 'en' &&
      initial.lang === 'en',
    JSON.stringify(initial),
  );

  // --- Probe 2: switching to zh-CN via the real change event -------------
  await page.evaluate(() => {
    const select = document.querySelector('#locale-select');
    select.value = 'zh-CN';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const zhState = await waitFor(
    page,
    async (p) => {
      const state = await p.evaluate(() => ({
        lang: document.documentElement.lang,
        stored: localStorage.getItem('gev:locale:v1'),
        value: document.querySelector('#locale-select')?.value,
        disabled: document.querySelector('#locale-select')?.disabled,
      }));
      // Only return once the switch has actually settled.
      return state.lang === 'zh-CN' && state.value === 'zh-CN' ? state : null;
    },
    15000,
  );
  record(
    'switch-zh-CN',
    Boolean(
      zhState &&
      zhState.lang === 'zh-CN' &&
      zhState.stored === 'zh-CN' &&
      zhState.value === 'zh-CN' &&
      zhState.disabled === false,
    ),
    JSON.stringify(zhState),
  );

  // P2-15：元数据之外必须验真实渲染文字——静态标签与 title 都要换成词表值。
  const zhText = await page.evaluate(() => ({
    title: document.title,
    heading: document.querySelector('.status-title')?.textContent || '',
    sourceKey:
      [...document.querySelectorAll('#flight-status .k')].find((n) =>
        /来源|Source/.test(n.textContent || ''),
      )?.textContent || '',
  }));
  record(
    'rendered-text-zh-CN',
    zhText.title === '实时航班' &&
      zhText.heading === '实时航班' &&
      zhText.sourceKey === '来源',
    JSON.stringify(zhText),
  );

  // --- Probe 3: switching back to English restores lang + title ----------
  await page.evaluate(() => {
    const select = document.querySelector('#locale-select');
    select.value = 'en';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const enState = await waitFor(
    page,
    async (p) => {
      const lang = await p.evaluate(() => document.documentElement.lang);
      return lang === 'en' ? lang : null;
    },
    15000,
  );
  const enText = await page.evaluate(() => ({
    title: document.title,
    sourceKey:
      [...document.querySelectorAll('#flight-status .k')].find((n) =>
        /来源|Source/.test(n.textContent || ''),
      )?.textContent || '',
  }));
  record(
    'switch-back-en',
    enState === 'en' &&
      enText.title === 'Live Flights' &&
      enText.sourceKey === 'Source',
    JSON.stringify(enText),
  );

  record(
    'no-pageerror',
    consoleErrors.length === 0,
    JSON.stringify(consoleErrors),
  );
  await page.close();

  // --- Probe 4: ?lang=en boots English before the scene modules ---------
  const page2 = await browser.newPage();
  await page2.goto(`${BASE}?lang=en&demo=480&verify=1`, {
    waitUntil: 'domcontentloaded',
  });
  const enBoot = await waitFor(
    page2,
    async (p) => {
      const state = await p.evaluate(() => ({
        lang: document.documentElement.lang,
        value: document.querySelector('#locale-select')?.value,
        optionCount: document.querySelector('#locale-select')?.options.length,
      }));
      return state.optionCount === 2 && state.value === 'en' ? state : null;
    },
    20000,
  );
  record(
    'boot-lang-query',
    Boolean(
      enBoot &&
      enBoot.lang === 'en' &&
      enBoot.value === 'en' &&
      enBoot.optionCount === 2,
    ),
    JSON.stringify(enBoot),
  );
  await page2.close();
} finally {
  await browser.close();
}

const passed = results.every((item) => item.ok);
console.log(JSON.stringify({ url: BASE, results, passed }, null, 2));
if (!passed) process.exitCode = 1;

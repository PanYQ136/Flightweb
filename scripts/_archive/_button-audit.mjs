import { resolveChromeExecutable } from './chrome-exec.mjs';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(new URL('package.json', import.meta.url));
const puppeteer = require('puppeteer-core');
const { executablePath: EXEC } = resolveChromeExecutable();

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'laptop', width: 1366, height: 768 },
  { name: 'landscape-small', width: 812, height: 375 },
];

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: true,
  args: [
    '--no-sandbox',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--disable-dev-shm-usage',
  ],
});

const all = {};
for (const vp of VIEWPORTS) {
  const page = await browser.newPage();
  await page.setViewport({ width: vp.width, height: vp.height });
  await page.goto('http://127.0.0.1:4301/?verify=1&demo=10', {
    waitUntil: 'domcontentloaded',
  });
  await new Promise((r) => setTimeout(r, 4000));
  // 展开天气面板模拟按钮全开状态
  await page.evaluate(() => {
    const p = document.getElementById('weather-suite');
    if (p) p.hidden = false;
  });
  await new Promise((r) => setTimeout(r, 200));

  const audit = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button')];
    const vis = btns.filter((b) => {
      const r = b.getBoundingClientRect();
      const s = getComputedStyle(b);
      return (
        r.width > 0 &&
        r.height > 0 &&
        s.visibility !== 'hidden' &&
        s.display !== 'none'
      );
    });
    const info = vis.map((b) => {
      const r = b.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      let top = null;
      try {
        const el = document.elementFromPoint(cx, cy);
        top = el
          ? `${el.tagName}#${el.id}.${(el.className || '').toString().slice(0, 40)}`
          : null;
      } catch {}
      return {
        id: b.id,
        cls: (b.className || '').toString().slice(0, 40),
        label: (b.getAttribute('aria-label') || b.title || b.textContent || '')
          .trim()
          .slice(0, 30),
        rect: {
          x: +r.x.toFixed(1),
          y: +r.y.toFixed(1),
          w: +r.width.toFixed(1),
          h: +r.height.toFixed(1),
        },
        centerTop: top,
        covered: top ? !b.contains(document.elementFromPoint(cx, cy)) : false,
      };
    });
    // 两两重叠（面积 > 0）
    const overlaps = [];
    for (let i = 0; i < info.length; i++) {
      for (let j = i + 1; j < info.length; j++) {
        const a = info[i].rect;
        const b = info[j].rect;
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ox > 0 && oy > 0) {
          overlaps.push({
            a: info[i].id || info[i].cls,
            b: info[j].id || info[j].cls,
            ox: +ox.toFixed(1),
            oy: +oy.toFixed(1),
          });
        }
      }
    }
    // 按钮与非按钮固定元素（面板/toast/徽标）重叠
    const others = [
      ...document.querySelectorAll('#cesiumContainer > div, .status-head'),
    ]
      .filter((e) => e.id && !['cesiumContainer'].includes(e.id))
      .map((e) => {
        const r = e.getBoundingClientRect();
        return {
          id: e.id,
          rect: {
            x: +r.x.toFixed(1),
            y: +r.y.toFixed(1),
            w: +r.width.toFixed(1),
            h: +r.height.toFixed(1),
          },
        };
      })
      .filter((o) => o.rect.w > 0 && o.rect.h > 0);
    const btnOtherOverlaps = [];
    for (const bi of info) {
      for (const o of others) {
        if (o.id === (bi.id || '').replace(/^dx-|^mt-|^cd-btn-|^mc-/, ''))
          continue;
        const a = bi.rect,
          b = o.rect;
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ox > 2 && oy > 2 && o.rect.w < 400) {
          btnOtherOverlaps.push({
            btn: bi.id || bi.cls,
            el: o.id,
            ox: +ox.toFixed(1),
            oy: +oy.toFixed(1),
          });
        }
      }
    }
    return {
      total: btns.length,
      visible: info.length,
      buttons: info,
      overlaps,
      btnOtherOverlaps,
    };
  });
  all[vp.name] = audit;
  console.log(`\n===== ${vp.name} ${vp.width}x${vp.height} =====`);
  console.log(`buttons total=${audit.total} visible=${audit.visible}`);
  console.log(
    'COVERED:',
    audit.buttons
      .filter((b) => b.covered)
      .map((b) => `${b.id}(${b.centerTop})`),
  );
  console.log('BTN-BTN OVERLAPS:', audit.overlaps);
  console.log('BTN-OTHER OVERLAPS:', audit.btnOtherOverlaps.slice(0, 20));
  await page.close();
}
writeFileSync('_logs/button-audit.json', JSON.stringify(all, null, 2));
await browser.close();

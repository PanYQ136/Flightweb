// fsltl-atlas-a320-v3.cjs —— v3 专用图集（不覆盖 v2 已验收的 a320_atlas_v2.png）
// 对照清单：B.2 重选 E 源带（先裁图目视定位，禁止照抄估值）+ B.3 V 带内收
const sharp = require("sharp");
const SRC = "C:/fsltl_work/orig/a320_CCA_orig.png";
const OUT = process.argv[2];
if (!OUT) { console.error("usage: node fsltl-atlas-a320-v3.cjs <out.png>"); process.exit(2); }
const T = 4096;

const L = { x: 0, w: 2680, vTop: 0.862, vBot: 0.745 };            // 机身带（正向），bodyL/bodyR 都取它
const V = { x: 0.035 * T, w: 0.102 * T, vTop: 0.176, vBot: 0.048 }; // B.3：各内收 0.008
const W = { x: 0.560 * T, w: 0.430 * T, vTop: 0.285, vBot: 0.100 }; // 机翼
// B.2：E 由银灰零件改为国航白色短舱条（目视定位：orig_full 中 4 条带凤凰的白色短舱）
const E = { x: 0.425 * T, w: 0.235 * T, vTop: 0.405, vBot: 0.265 };

const D = {
  bodyL: { x: 0, y: 2560, w: 2680, h: 471 },
  bodyR: { x: 0, y: 2048, w: 2680, h: 471 },
  vtail: { x: 2703, y: 3072, w: 552, h: 983 },
  wing: { x: 0, y: 1475, w: 2680, h: 512 },
  eng: { x: 2703, y: 1475, w: 716, h: 1475 },
};

function rect(s) {
  const t = Math.round((1 - s.vTop) * T), b = Math.round((1 - s.vBot) * T);
  return { left: Math.round(s.x), top: t, width: Math.round(s.w), height: b - t };
}

// 把接近紫灰底（约 150/155/185）的像素替换为白，只做去底、不改涂装
async function deback(buf, info) {
  const ch = info.channels;
  for (let i = 0; i < buf.length; i += ch) {
    const r = buf[i], g2 = buf[i + 1], b2 = buf[i + 2];
    if (b2 > r + 18 && b2 > 140 && r > 110 && g2 > 110) {
      buf[i] = 248; buf[i + 1] = 248; buf[i + 2] = 250;
    }
  }
  return buf;
}

(async () => {
  const vr = rect(V);
  const probe = await sharp(SRC).extract(vr).raw().toBuffer({ resolveWithObject: true });
  const pch = probe.info.channels;
  let red = 0, n = 0;
  for (let i = 0; i < probe.data.length; i += pch * 4) {
    n++;
    if (probe.data[i] > 140 && probe.data[i + 1] < 90 && probe.data[i + 2] < 90) red++;
  }
  const vpct = (red / Math.max(n, 1)) * 100;
  console.log("V_SRC red%", vpct.toFixed(2));
  if (vpct < 5) { console.error("ABORT: V_SRC 红像素 < 5%，坐标可能写错"); process.exit(1); }

  const pieces = [];
  const add = async (s, d, fl) => {
    let im = sharp(SRC).extract(rect(s)).resize(d.w, d.h, { fit: "fill" });
    if (fl) im = im.flop();
    pieces.push({ input: await im.png().toBuffer(), left: d.x, top: T - d.y - d.h });
  };
  await add(L, D.bodyL, false);
  await add(L, D.bodyR, true);   // bodyR = bodyL 的水平镜像（v2 已验证组合，勿再在 UV 层翻转）
  await add(V, D.vtail, false);
  await add(W, D.wing, false);

  // E 单独走：先裁、再去紫灰底、再铺
  {
    const eRect = rect(E);
    const raw = await sharp(SRC).extract(eRect).resize(D.eng.w, D.eng.h, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
    const cleaned = await deback(raw.data, raw.info);
    const buf = await sharp(cleaned, { raw: { width: raw.info.width, height: raw.info.height, channels: raw.info.channels } }).png().toBuffer();
    pieces.push({ input: buf, left: D.eng.x, top: T - D.eng.y - D.eng.h });
    console.log("E src rect", JSON.stringify(eRect), "-> DST", D.eng.w + "x" + D.eng.h);
  }

  const base = await sharp({ create: { width: T, height: T, channels: 4, background: { r: 236, g: 236, b: 238, alpha: 1 } } }).png().toBuffer();
  await sharp(base).composite(pieces).png().toFile(OUT);
  console.log("atlas v3 ->", OUT);
})();

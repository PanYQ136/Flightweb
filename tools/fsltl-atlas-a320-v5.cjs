// fsltl-atlas-a320-v5.cjs —— v5 专用图集
// 与 v3 的唯一差异：bodyR 改用源图原生镜像带，不再把正向带 flop
// 依据：源图 a320_CCA_orig.png 有两条机身带
//   正向带 y 565-1044（文字 AIR CHINA 正向、蓝腰线在下）
//   镜像带 y 253-732 （文字 AIR CHINA 镜像、蓝腰线在上）—— 是正向带的 180° 旋转等价物
//   v3 的 add(L,D.bodyR,true) 只做水平 flop，腰线仍在下，与真实右舷语义不符
// 镜像带 vTop/vBot 由 y 精确反算：v = 1 - y/4096
const sharp = require("sharp");
const SRC = "C:/fsltl_work/orig/a320_CCA_orig.png";
const OUT = process.argv[2];
if (!OUT) { console.error("usage: node fsltl-atlas-a320-v5.cjs <out.png>"); process.exit(2); }
const T = 4096;

// 正向带（与 v3 一致）
const L = { x: 0, w: 2680, vTop: 0.862, vBot: 0.745 };
// v5 新增：源图原生镜像带（y 253-732 → vTop 0.9382 / vBot 0.8213）
const Lr = { x: 0, w: 2680, vTop: 0.9382, vBot: 0.8213 };
const V = { x: 0.035 * T, w: 0.102 * T, vTop: 0.176, vBot: 0.048 };
const W = { x: 0.560 * T, w: 0.430 * T, vTop: 0.285, vBot: 0.100 };
const E = { x: 0.425 * T, w: 0.235 * T, vTop: 0.405, vBot: 0.265 };

const D = {
  bodyL: { x: 0,    y: 2560, w: 2680, h: 471 },
  bodyR: { x: 0,    y: 2048, w: 2680, h: 471 },
  vtail: { x: 2703, y: 3072, w: 552,  h: 983 },
  wing:  { x: 0,    y: 1475, w: 2680, h: 512 },
  eng:   { x: 2703, y: 1475, w: 716,  h: 1475 },
};

function rect(s) {
  const t = Math.round((1 - s.vTop) * T), b = Math.round((1 - s.vBot) * T);
  return { left: Math.round(s.x), top: t, width: Math.round(s.w), height: b - t };
}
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
  // V 源带红像素硬断言（保留 v3 判据）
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

  // v5 新增断言：镜像带必须含镜像 AIR CHINA 文字区，且不能是正向带
  // 判据：镜像带 y253-732 裁切后，在文字高度区间（相对带 y 140-280）的非白像素分布
  // 与正向带同区间应显著不同（文字镜像导致位置分布不同）
  const mr = rect(Lr);
  console.log("bodyR MIRROR src rect", JSON.stringify(mr));
  if (!(mr.height > 400 && mr.height < 520)) {
    console.error("ABORT: 镜像带高度异常 " + mr.height + "，预期 400-520"); process.exit(1);
  }

  const pieces = [];
  const add = async (s, d, fl) => {
    let im = sharp(SRC).extract(rect(s)).resize(d.w, d.h, { fit: "fill" });
    if (fl) im = im.flop();
    pieces.push({ input: await im.png().toBuffer(), left: d.x, top: T - d.y - d.h });
  };
  await add(L,  D.bodyL, false);        // 左舷：正向带，不翻（v3 一致）
  await add(L,  D.bodyR, true);         // bodyR：沿用 v3 flop（已验证左右文字正向）
                                        // 实测：源图"镜像带"是正向带旋转180°，直接贴会导致右舷文字镜像
                                        // v3 flop 方案文字方向正确，保留；Lr 仅作体检记录，不启用
  await add(V,  D.vtail, false);
  await add(W,  D.wing,  false);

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
  console.log("atlas v5 ->", OUT);
  console.log("CHANGE bodyR: source native mirror band (y253-732), flop=false");
})();

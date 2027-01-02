/**
 * 机型 / 涂装展厅与回归出图 —— 纯函数层（不依赖 three / Cesium）。
 *
 * 预设均指向已存在的 FSLTL 官方底模/姿态表/航司图集或旧涂装 GLB（资产在本地与
 * 线上 R2 提供，不进 git）。指标计算作用于 ImageData（透明底 PNG 合成后）。
 */

export const GALLERY_PRESETS = Object.freeze([
  Object.freeze({
    id: 'a320-cca',
    label: 'A320 · 国航 CCA',
    family: 'a320',
    typeCode: 'A320',
    airlineIcao: 'CCA',
    kind: 'fsltl',
    sourceLabel: 'FSLTL 官方底模 + 航司图集',
    url: '/models/fsltl/official/A320.glb',
    posesUrl: '/models/fsltl/a320/a320.poses.json',
    textureUrl: '/models/fsltl/tex/a320_CCA.webp',
    baseUrl: '/models/a320.glb',
  }),
  Object.freeze({
    id: 'b738-ces',
    label: 'B738 · 东航 CES',
    family: 'b738',
    typeCode: 'B738',
    airlineIcao: 'CES',
    kind: 'fsltl',
    sourceLabel: 'FSLTL 官方底模 + 航司图集',
    url: '/models/fsltl/official/B738.glb',
    posesUrl: '/models/fsltl/b738/b738.poses.json',
    textureUrl: '/models/fsltl/tex/b738_CES.webp',
    baseUrl: '/models/csl/types/b738.glb',
  }),
  Object.freeze({
    id: 'a320csl-cca',
    label: 'A320 · 国航旧涂装 GLB',
    family: 'a320csl',
    typeCode: 'A320',
    airlineIcao: 'CCA',
    kind: 'livery-glb',
    sourceLabel: '旧涂装 GLB（无 FSLTL 姿态）',
    url: '/models/liveries/a320csl/CCA.glb',
    posesUrl: null,
    textureUrl: null,
    baseUrl: '/models/csl/types/a320csl.glb',
  }),
]);

export const EXPORT_PRESETS = Object.freeze([
  Object.freeze({
    id: 'wide',
    label: '16:9 · 1200×675',
    width: 1200,
    height: 675,
  }),
  Object.freeze({
    id: 'tall',
    label: '4:5 · 1080×1350',
    width: 1080,
    height: 1350,
  }),
]);

export const GALLERY_EXPORT_MARGIN = 1.22;
export const DHASH_HAMMING_LIMIT = 8;

export function galleryPresetById(id) {
  return GALLERY_PRESETS.find((p) => p.id === id) || GALLERY_PRESETS[0];
}

export function exportPresetById(id) {
  return EXPORT_PRESETS.find((p) => p.id === id) || EXPORT_PRESETS[0];
}

const clamp01 = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
};

export function normalizePoseValue(value) {
  return Math.round(clamp01(value) * 100) / 100;
}

/**
 * 画面健康指标（alpha>16 的像素视为前景）。
 * @param {{data: Uint8ClampedArray|number[], width: number, height: number}} imageData
 */
export function analyzeImageData(imageData) {
  const data = imageData?.data;
  const width = Math.max(0, Math.floor(Number(imageData?.width) || 0));
  const height = Math.max(0, Math.floor(Number(imageData?.height) || 0));
  const total = width * height;
  if (!data || !width || !height || data.length < total * 4) {
    return {
      width,
      height,
      coverage: 0,
      centroid: { x: 0.5, y: 0.5 },
      centroidOffsetPct: 100,
      marginMinPct: 0,
      luminanceMean: 0,
      luminanceStd: 0,
      colors: 0,
      bbox: null,
      foregroundPixels: 0,
    };
  }
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let lumSum = 0;
  let lumSq = 0;
  const colorSet = new Set();
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      if (a <= 16) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      count += 1;
      sumX += x + 0.5;
      sumY += y + 0.5;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumSum += lum;
      lumSq += lum * lum;
      colorSet.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    }
  }
  if (count === 0) {
    return {
      width,
      height,
      coverage: 0,
      centroid: { x: 0.5, y: 0.5 },
      centroidOffsetPct: 100,
      marginMinPct: 0,
      luminanceMean: 0,
      luminanceStd: 0,
      colors: 0,
      bbox: null,
      foregroundPixels: 0,
    };
  }
  const cx = sumX / count;
  const cy = sumY / count;
  const mean = lumSum / count;
  const rawVariance = lumSq / count - mean * mean;
  const variance = Math.abs(rawVariance) < 1e-6 ? 0 : Math.max(0, rawVariance);
  const marginPx = Math.min(minX, width - 1 - maxX, minY, height - 1 - maxY);
  const marginMinPct = (marginPx / Math.min(width, height)) * 100;
  const centroidOffsetPct =
    Math.hypot((cx - width / 2) / width, (cy - height / 2) / height) * 100;
  return {
    width,
    height,
    coverage: count / total,
    centroid: { x: cx / width, y: cy / height },
    centroidOffsetPct,
    marginMinPct,
    luminanceMean: mean,
    luminanceStd: Math.sqrt(variance),
    colors: colorSet.size,
    bbox: { minX, maxX, minY, maxY },
    foregroundPixels: count,
  };
}

/** 合成到固定深色背景后按块平均灰度，输出 width×height 的 Float32 灰度。 */
export function downsampleGray(imageData, outW = 9, outH = 8) {
  const data = imageData?.data;
  const w = Math.max(0, Math.floor(Number(imageData?.width) || 0));
  const h = Math.max(0, Math.floor(Number(imageData?.height) || 0));
  const ow = Math.max(1, Math.floor(outW));
  const oh = Math.max(1, Math.floor(outH));
  const out = new Float32Array(ow * oh);
  if (!data || !w || !h) return out;
  const bg = [11, 16, 22];
  for (let oy = 0; oy < oh; oy += 1) {
    const y0 = Math.floor((oy * h) / oh);
    const y1 = Math.max(y0 + 1, Math.floor(((oy + 1) * h) / oh));
    for (let ox = 0; ox < ow; ox += 1) {
      const x0 = Math.floor((ox * w) / ow);
      const x1 = Math.max(x0 + 1, Math.floor(((ox + 1) * w) / ow));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < Math.min(h, y1); y += 1) {
        for (let x = x0; x < Math.min(w, x1); x += 1) {
          const i = (y * w + x) * 4;
          const a = data[i + 3] / 255;
          const r = data[i] * a + bg[0] * (1 - a);
          const g = data[i + 1] * a + bg[1] * (1 - a);
          const b = data[i + 2] * a + bg[2] * (1 - a);
          sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          n += 1;
        }
      }
      out[oy * ow + ox] = n > 0 ? sum / n : 0;
    }
  }
  return out;
}

/** 64-bit dHash：9×8 灰度逐行比较相邻像素，返回 16 位十六进制串。 */
export function dHashFromImageData(imageData) {
  const gray = downsampleGray(imageData, 9, 8);
  let bits = '';
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      bits += gray[y * 9 + x] > gray[y * 9 + x + 1] ? '1' : '0';
    }
  }
  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    hex += Number.parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

const POPCOUNT4 = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** 两个 16 位十六进制 dHash 的汉明距离；非法输入返回 64。 */
export function hammingDistanceHex(a, b) {
  const sa = String(a || '').toLowerCase();
  const sb = String(b || '').toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(sa) || !/^[0-9a-f]{16}$/.test(sb)) return 64;
  let dist = 0;
  for (let i = 0; i < 16; i += 1) {
    const x = Number.parseInt(sa[i], 16) ^ Number.parseInt(sb[i], 16);
    dist += POPCOUNT4[x & 0xf] ?? 0;
  }
  return dist;
}

/** 指标硬门槛（与审查手册一致；返回未通过项列表，空数组表示通过）。 */
export function galleryMetricFailures(metrics) {
  const failures = [];
  if (!metrics || !(metrics.coverage > 0)) {
    return ['画面空白：coverage=0'];
  }
  if (metrics.coverage < 0.02 || metrics.coverage > 0.65) {
    failures.push(`coverage 越界：${metrics.coverage.toFixed(3)}`);
  }
  if (metrics.centroidOffsetPct > 12) {
    failures.push(`质心偏差过大：${metrics.centroidOffsetPct.toFixed(1)}%`);
  }
  if (metrics.luminanceStd < 8) {
    failures.push(`灰度标准差过低：${metrics.luminanceStd.toFixed(1)}`);
  }
  if (metrics.colors < 20) {
    failures.push(`量化色数不足：${metrics.colors}`);
  }
  if (metrics.marginMinPct < 2) {
    failures.push(`四边留白不足：${metrics.marginMinPct.toFixed(1)}%`);
  }
  return failures;
}

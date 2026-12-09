/**
 * src/compat/legacyCapabilities.js — 从 FlightMap legacy 层迁入的三个纯前端能力。
 *
 * 合并背景：FlightMap 的早期实现（legacy/index-old-cesium.html）拥有三项
 * flight-web 主线没有的纯前端能力。它们以独立模块形式随工程分发，默认不
 * 接入主链路——接入属于产品决策，且不能破坏已验收的冷启动与 90 项功能。
 *
 * 本文件不 import Cesium、不碰 DOM 状态、无副作用，可安全单测。
 */

/* ── 1. GCJ-02 纠偏（高德瓦片为 GCJ-02，航空数据为 WGS-84）────────── */

const GCJ_PI = Math.PI;
const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

function outOfChina(lat, lon) {
  return !(lon > 73.66 && lon < 135.05 && lat > 3.86 && lat < 53.55);
}
function transformLat(x, y) {
  let r =
    -100 +
    2 * x +
    3 * y +
    0.2 * y * y +
    0.1 * x * y +
    0.2 * Math.sqrt(Math.abs(x));
  r +=
    ((20 * Math.sin(6 * x * GCJ_PI) + 20 * Math.sin(2 * x * GCJ_PI)) * 2) / 3;
  r += ((20 * Math.sin(y * GCJ_PI) + 40 * Math.sin((y / 3) * GCJ_PI)) * 2) / 3;
  r +=
    ((160 * Math.sin((y / 12) * GCJ_PI) + 320 * Math.sin((y * GCJ_PI) / 30)) *
      2) /
    3;
  return r;
}
function transformLon(x, y) {
  let r =
    300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r +=
    ((20 * Math.sin(6 * x * GCJ_PI) + 20 * Math.sin(2 * x * GCJ_PI)) * 2) / 3;
  r += ((20 * Math.sin(x * GCJ_PI) + 40 * Math.sin((x / 3) * GCJ_PI)) * 2) / 3;
  r +=
    ((150 * Math.sin((x / 12) * GCJ_PI) + 300 * Math.sin((x / 30) * GCJ_PI)) *
      2) /
    3;
  return r;
}

/** WGS-84 → GCJ-02（显示对齐高德底图时用）。境外原样返回。[lat, lon] */
export function wgsToGcj(lat, lon) {
  if (outOfChina(lat, lon)) return [lat, lon];
  const dLat = transformLat(lon - 105, lat - 35);
  const dLon = transformLon(lon - 105, lat - 35);
  const radLat = (lat / 180) * GCJ_PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  const latDelta =
    (dLat * 180) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * GCJ_PI);
  const lonDelta =
    (dLon * 180) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * GCJ_PI);
  return [lat + latDelta, lon + lonDelta];
}

/** GCJ-02 → WGS-84（迭代反解，取图中心发请求时用）。境外原样返回。 */
export function gcjToWgs(lat, lon) {
  if (outOfChina(lat, lon)) return [lat, lon];
  let wLat = lat;
  let wLon = lon;
  for (let i = 0; i < 3; i++) {
    const g = wgsToGcj(wLat, wLon);
    wLat += lat - g[0];
    wLon += lon - g[1];
  }
  return [wLat, wLon];
}

/* ── 2. GPU 分级探测（移动端/弱显卡降质）───────────────────────── */

/** 显卡名 → 档位。保守策略：无法判断时取 medium。 */
export function scoreGpuTier(name) {
  const s = String(name || '').toLowerCase();
  if (
    /(swiftshader|llvmpipe|software|basic render|mali-4|mali-t[0-7]|adreno\s?[23]\d\d|powervr\s?sgx)/.test(
      s,
    )
  )
    return 'low';
  if (
    /(rtx|gtx\s?(9|10|16|20|30|40)\d|radeon\s?rx|\brx\s?\d{3,4}|apple\s?m\d|arc\s?a\d|adreno\s?7\d\d|immortalis|mali-g[78]\d|xclipse)/.test(
      s,
    )
  )
    return 'high';
  return 'medium';
}

/**
 * 探测当前设备档位。无副作用：探测用的 WebGL 上下文会主动 lose。
 * 返回一个描述对象，调用方据此决定 resolutionScale/MSAA/SSE 等参数。
 */
export function detectGpuProfile(globals = globalThis) {
  const out = { name: 'unknown', tier: 'medium', mobile: false };
  try {
    out.mobile = globals.matchMedia?.('(pointer: coarse)').matches || false;
  } catch {
    /* 保持默认 */
  }
  try {
    const doc = globals.document;
    if (!doc?.createElement) return out;
    const canvas = doc.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) {
      out.name = 'no-webgl';
      out.tier = 'low';
      return out;
    }
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const raw = ext
      ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    out.name = String(raw || 'unknown')
      .replace(/\s*\(0x[0-9a-f]+\)/gi, '')
      .replace(/^ANGLE \(/, '')
      .replace(/\)$/, '')
      .trim();
    out.tier = scoreGpuTier(out.name);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    /* 保持默认 */
  }
  const nav = globals.navigator || {};
  const cores = nav.hardwareConcurrency || 8;
  const mem = nav.deviceMemory || 4;
  if (cores <= 2 || mem <= 2) out.tier = 'low';
  if (out.mobile && out.tier === 'high' && cores <= 4) out.tier = 'medium';
  return out;
}

/* ── 3. 设备定位（浏览器精确定位，可选 IP 兜底由服务端提供）─────── */

/**
 * 取一次设备位置。使用 Promise 包装 navigator.geolocation，
 * 不依赖任何 UI 元素；调用方自行决定如何展示与是否 flyTo。
 * @param {{ timeoutMs?: number, maximumAgeMs?: number, enableHighAccuracy?: boolean }} opts
 * @returns {Promise<{lat:number, lon:number, accuracy:number, provider:'gps'}>}
 */
export function locateDevice(opts = {}, globals = globalThis) {
  const geo = globals.navigator?.geolocation;
  if (!geo) return Promise.reject(new Error('geolocation-unavailable'));
  return new Promise((resolve, reject) => {
    geo.getCurrentPosition(
      (pos) =>
        resolve({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracy: pos.coords.accuracy || 0,
          provider: 'gps',
        }),
      (err) => reject(err || new Error('geolocation-failed')),
      {
        timeout: opts.timeoutMs ?? 10000,
        maximumAge: opts.maximumAgeMs ?? 60000,
        enableHighAccuracy: opts.enableHighAccuracy ?? true,
      },
    );
  });
}

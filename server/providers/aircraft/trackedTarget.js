/**
 * @module trackedTarget
 * @description 被跟踪目标的「直连补数」通道。
 *
 * 问题：OpenSky 主链的信用治理会把响应缓存 TTL 拉到 9 / 30 / 90 / 300 s
 * （见 opensky.js 的 openskyAdaptiveTtlMs）。客户端航位推算最多外推 300 s
 * （motionModel.staleCoastLimitSeconds），于是 TTL 拉到 300 s 档时，被跟踪的
 * 那一架几乎正好卡在外推上限：位置停住、速度高度变成「上次已知」，用户看到
 * 的就是「飞一会儿数据就过期」。bbox 量化（2.5°–15°）和 250 nm 区域兜底也
 * 可能把目标漏在框外。
 *
 * 做法：`/api/flights?track=<icao24>` 时，用**免费**区域源（adsb.lol → adsb.fi
 * 的单机接口）单独刷新这一架，再合并进 OpenSky 形状的快照体。只花一次区域
 * 请求（12 s 缓存 + 单飞），不占 OpenSky 的 4 credits/次配额；OpenSky 行本身
 * 更新时（last_contact 更新）保留原行，不降级。
 *
 * 线格式与 openskyView/adsbLolFallback 一致：states 行沿用 OpenSky 17 列，
 * 由 normalizeAdsbLolPointResponse 生成，避免两套解析。
 */

import { normalizeAdsbLolPointResponse } from '../../../src/state/adsbLolFallback.js';
import {
  coalesceProxyRequest,
  readResponseJsonCapped,
} from '../common/http.js';
import {
  ADSBFI_TIMEOUT_MS,
  ADSBLOL_POINT_TIMEOUT_MS,
} from '../common/timeouts.js';
import { adsbFiHexUrl } from './adsbfi.js';

/** 单机补数缓存（ms）：与区域点缓存同档，30 s 轮询下每 30 s 只打一次上游。 */
export const TRACKED_TARGET_CACHE_MS = 12_000;
/** 缓存条目上限，防止跟踪过多目标时 Map 无界增长。 */
const TRACKED_TARGET_CACHE_MAX = 64;
/** 单机响应预算：adsb.lol /v2/icao 实测 ~0.5 KB，2 MB 足够兜住异常页。 */
const TRACKED_TARGET_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 现役 OpenSky 行比区域行新这么多秒时，保留 OpenSky 行（不降级）。 */
const TRACKED_KEEP_NEWER_SEC = 5;
/** 快照里这一架的接触时间已经这么新，就不再打区域源（省一次外网往返）。 */
const TRACKED_FRESH_ENOUGH_SEC = 20;

/** @type {Map<string, {state:Array|null, source:string|null, at:number}>} */
const _trackedCache = new Map();
/** @type {Map<string, Promise<{state:Array|null, source:string|null, at:number}>>} */
const _trackedInFlight = new Map();

/**
 * 从请求里取被跟踪的 icao24。只接受 6 位十六进制，其他一律视为未跟踪。
 * @param {import('node:http').IncomingMessage} req
 * @returns {string} 小写 icao24，或空串。
 */
export function trackedIcaoFromRequest(req) {
  const raw = String(
    new URL(req?.url || '/', 'http://localhost').searchParams.get('track') ||
      '',
  )
    .trim()
    .toLowerCase();
  return /^[0-9a-f]{6}$/.test(raw) ? raw : '';
}

/** LRU 写入：命中先删再插，超容量淘汰最旧。 */
function cachePut(icao, entry) {
  _trackedCache.delete(icao);
  _trackedCache.set(icao, entry);
  while (_trackedCache.size > TRACKED_TARGET_CACHE_MAX) {
    _trackedCache.delete(_trackedCache.keys().next().value);
  }
}

/**
 * 依次向区域源要这一架的状态行；任意源给出带经纬度的行即返回。
 * @param {string} icao
 * @returns {Promise<{state:Array, source:string}|null>}
 */
async function fetchRegionalState(icao) {
  const sources = [
    {
      id: 'adsb.lol',
      url: `https://api.adsb.lol/v2/icao/${icao}`,
      timeoutMs: ADSBLOL_POINT_TIMEOUT_MS,
    },
    {
      id: 'adsb.fi',
      url: adsbFiHexUrl(icao),
      timeoutMs: ADSBFI_TIMEOUT_MS,
    },
  ];
  for (const source of sources) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), source.timeoutMs);
    try {
      const upstream = await fetch(source.url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'gods-eye-view-tracked-target/1.0',
        },
        signal: controller.signal,
      });
      if (!upstream.ok) throw new Error(`upstream HTTP ${upstream.status}`);
      const payload = await readResponseJsonCapped(
        upstream,
        TRACKED_TARGET_MAX_RESPONSE_BYTES,
      );
      const normalized = normalizeAdsbLolPointResponse(payload);
      const state =
        normalized.states.find(
          (row) => String(row?.[0] || '').toLowerCase() === icao,
        ) || null;
      if (state) return { state, source: source.id };
    } catch (error) {
      // 单个区域源失败不阻塞下一个；两个都失败时由调用方按「无补数」处理。
      console.warn(`[${source.id} Tracked Target]`, error?.message || error);
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return null;
}

/**
 * 取被跟踪目标的实时状态行（12 s 缓存 + 单飞）。
 * @param {string} icao
 * @returns {Promise<{state:Array|null, source:string|null, at:number}>}
 */
export async function liveTrackedState(icao) {
  const cached = _trackedCache.get(icao);
  if (cached && Date.now() - cached.at < TRACKED_TARGET_CACHE_MS) {
    return cached;
  }
  const request = coalesceProxyRequest(_trackedInFlight, icao, async () => {
    const found = await fetchRegionalState(icao);
    const entry = {
      state: found?.state ?? null,
      source: found?.source ?? null,
      at: Date.now(),
    };
    cachePut(icao, entry);
    return entry;
  });
  return request.promise;
}

/**
 * 把实时行并进快照体：已有更「新」的 OpenSky 行时保留原行。
 *
 * 纯函数，便于单测；`live` 由调用方先取。
 * @param {string} body - OpenSky 形状的 JSON 文本。
 * @param {string} icao - 小写 6 位 hex。
 * @param {Array|null} live - 区域源给的状态行。
 * @returns {{body:string, merged:boolean}}
 */
export function spliceTrackedState(body, icao, live) {
  if (!live) return { body, merged: false };
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return { body, merged: false };
  }
  if (!payload || !Array.isArray(payload.states)) {
    return { body, merged: false };
  }
  const index = payload.states.findIndex(
    (row) => String(row?.[0] || '').toLowerCase() === icao,
  );
  if (index >= 0) {
    const existingContact = Number(payload.states[index]?.[4]);
    const liveContact = Number(live?.[4]);
    if (
      Number.isFinite(existingContact) &&
      Number.isFinite(liveContact) &&
      existingContact > liveContact + TRACKED_KEEP_NEWER_SEC
    ) {
      // OpenSky 这一拍比区域源新：保留主链行，只标记「已覆盖」。
      return { body, merged: true };
    }
    payload.states[index] = live;
  } else {
    payload.states.push(live);
  }
  return { body: JSON.stringify(payload), merged: true };
}

/**
 * 响应体 + 补数头。`track` 为空或目标无实时行时原样返回 body。
 *
 * 快照里这一架的 last_contact 还新（≤20 s）就完全跳过区域源：OpenSky 正常
 * 刷新时这条通道不该产生任何额外外网请求，也不该给主链加延迟。
 * @param {string} body
 * @param {string} icao
 * @param {number} [now]
 * @returns {Promise<{body:string, headers:Record<string,string>}>}
 */
export async function withTrackedTarget(body, icao, now = Date.now()) {
  if (!icao) return { body, headers: {} };
  let currentAgeSec = Infinity;
  try {
    const payload = JSON.parse(body);
    const row = Array.isArray(payload?.states)
      ? payload.states.find(
          (item) => String(item?.[0] || '').toLowerCase() === icao,
        )
      : null;
    const contactSec = Number(row?.[4]);
    if (Number.isFinite(contactSec)) currentAgeSec = now / 1000 - contactSec;
  } catch {
    // 非 JSON 体（错误响应）没有可补的目标，原样返回。
    return { body, headers: {} };
  }
  if (currentAgeSec <= TRACKED_FRESH_ENOUGH_SEC) {
    return {
      body,
      headers: {
        'X-Track-Target': icao,
        'X-Track-Source': 'snapshot',
        'X-Track-Merged': '0',
        'X-Track-Age-Ms': String(Math.round(Math.max(0, currentAgeSec) * 1000)),
      },
    };
  }
  const entry = await liveTrackedState(icao);
  const spliced = spliceTrackedState(body, icao, entry?.state ?? null);
  const headers = {
    'X-Track-Target': icao,
    'X-Track-Source': entry?.source || 'none',
    'X-Track-Merged': spliced.merged ? '1' : '0',
    'X-Track-Age-Ms': String(Math.max(0, now - (entry?.at ?? now))),
  };
  return { body: spliced.body, headers };
}

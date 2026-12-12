/**
 * R5：选中详情卡的字段映射（纯函数，单测覆盖）。
 * 口径：FR24/飞常准 信息架构；缺失一律 null（UI 显示 "—"），不得编造。
 * coast/stale 时动态字段标灰（UI 加 is-coast + STALE  tag）。
 */
import {
  airlineFromCallsign,
  airlineLiveryCode,
} from '../domain/airlineRegistry.js';
import { typeModelKey } from '../domain/aircraftType.js';
import { CLASS_MODEL_REAL } from '../domain/aircraftClass.js';
import { isNoUvFamily } from './liveryRegistry.js';
import { photoApiUrl } from './planePhoto.js';
import { airportNameZh } from '../domain/airportNamesZh.js';
import {
  airportOpenInfo,
  loadAirportLibrary as loadAirportShards,
} from './generated/airportsOpenAccessor.js';

const clean = (v) => {
  const s = String(v ?? '').trim();
  return s ? s : null;
};
const num = (v) => (Number.isFinite(v) ? v : null);

/**
 * 详情卡飞行阶段（纯函数，便于单测）。
 * 只使用已上报字段：onGround / 气压高度 / 垂直速率；不猜测航路或目的地。
 * @param {{onGround?: boolean, altitudeM?: number|null, verticalRateMps?: number|null}} m
 * @returns {'ground'|'climb'|'cruise'|'descent'|'approach'}
 */
export function flightPhase(m) {
  if (m?.onGround === true) return 'ground';
  const alt = num(m?.altitudeM);
  const rate = num(m?.verticalRateMps);
  if (alt != null && alt < 1500 && rate != null && rate <= -20)
    return 'approach';
  if (rate != null && rate >= 1.5) return 'climb';
  if (rate != null && rate <= -1.5) return 'descent';
  return 'cruise';
}

/** 球面距离（km）；坐标非法返回 null。 */
export function distanceKm(lat1, lon1, lat2, lon2) {
  const a = [lat1, lon1, lat2, lon2].map((v) => num(v));
  if (a.some((v) => v == null)) return null;
  const [la1, lo1, la2, lo2] = a;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(la2 - la1);
  const dLon = toRad(lo2 - lo1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(la1)) * Math.cos(toRad(la2)) * Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * 起降机场之间的直线进度估算（不是实际航迹，也不是航班计划时刻）。
 * 只有起降机场坐标和当前位置都可用时才返回；否则 null，UI 不显示假进度。
 * 偏离大圆航线超过 300 km 时标 offRoute：仍给“距目的地”直线距离，但不画进度、
 * 不给 ETA，避免把“飞过头/绕飞”误报成 100% 已飞。
 * @param {Object|null} m flightDetailModel() 结果
 * @param {number} [nowMs]
 * @returns {{percent:number, totalKm:number, flownKm:number, remainingKm:number,
 *   etaMs:number|null, offRoute:boolean}|null}
 */
export function routeProgress(m, nowMs = Date.now()) {
  if (!m) return null;
  const o = m.originDetail?.open;
  const d = m.destinationDetail?.open;
  if (!o || !d) return null;
  const totalKm = distanceKm(o.lat, o.lon, d.lat, d.lon);
  if (totalKm == null || totalKm < 1) return null;
  const flownKm = distanceKm(o.lat, o.lon, m.latitude, m.longitude);
  const toDestKm = distanceKm(m.latitude, m.longitude, d.lat, d.lon);
  if (flownKm == null || toDestKm == null) return null;
  // 用三边长度求当前位置到大圆弦的横向偏离（平面近似，仅用于 300 km 阈值）。
  const alongRaw =
    (flownKm * flownKm + totalKm * totalKm - toDestKm * toDestKm) /
    (2 * totalKm);
  const alongKm = Math.min(totalKm, Math.max(0, alongRaw));
  const crossKm = Math.sqrt(Math.max(0, flownKm * flownKm - alongKm * alongKm));
  const offRoute = crossKm > 300;
  const remainingKm = toDestKm;
  const percent = Math.min(100, Math.max(0, (alongKm / totalKm) * 100));
  const speedKmh = num(m.speedKmh);
  const canEta =
    !offRoute &&
    !m.onGround &&
    !m.coast &&
    speedKmh != null &&
    speedKmh > 20 &&
    remainingKm > 1;
  return {
    percent,
    totalKm,
    flownKm: alongKm,
    remainingKm,
    etaMs: canEta ? nowMs + (remainingKm / speedKmh) * 3600_000 : null,
    offRoute,
  };
}

/**
 * @param {Object|null} d layer getTrackedDetail() 描述符
 * @returns {Object|null} 详情卡 presentation model；无选中返回 null
 */
export function flightDetailModel(d) {
  if (!d || !d.icao24) return null;
  const airline = airlineFromCallsign(d.callsign);
  const altitudeM = num(d.altitudeM);
  const velocityMps = num(d.velocityMps);
  const hex = String(d.icao24).toLowerCase();
  // `d.airline` is a display NAME, not an ICAO code; never feed it to a
  // livery/logo lookup. Prefer the registry identity, then a real 3-letter
  // descriptor code, then the callsign prefix (which may be asset-only).
  const detailAirlineIcao = clean(d.airlineIcao)?.toUpperCase() || null;
  const explicitIcao =
    detailAirlineIcao && /^[A-Z]{3}$/.test(detailAirlineIcao)
      ? detailAirlineIcao
      : null;
  const airlineIcao =
    airline?.icao || explicitIcao || airlineLiveryCode(d.callsign);
  // 照片：Planespotters 主源、Airport-Data 严格校验兜底（用户 2026-11-22 需求）。
  // 浏览器不能直连上游 API
  // （上游 2026-11 起强制服务端 UA 带联系方式），详情卡经同源 /api/photo-meta 取
  // 返回的展示地址（Planespotters 原图 / Airport-Data 同源代理），零本地落盘；
  // 加载失败/无图由卡片走 CSS 占位。
  // 家族键仍与 3D 资产同源（typeModelKey），但不再用于拼本地照片路径。
  const resolved = typeModelKey(
    d.typeCode,
    d.klass || 'airliner',
    CLASS_MODEL_REAL,
  );
  const family = resolved.key;
  const noUv = isNoUvFamily(family) || d.paintNoUv === true;
  const isDemo = d.sourceMode === 'demo';
  // 演示机队使用合成 hex/注册号；若仍按 hex 查 Planespotters，会命中真实但
  // 无关的飞机照片（如 a1e019 是 NX22QU Beechcraft QU-22B）。演示模式只显示
  // 本地涂装/占位，不请求远端机体照片。
  const remotePhotoUrl = isDemo ? null : photoApiUrl(hex);
  const photoCandidates = remotePhotoUrl ? [remotePhotoUrl] : [];
  const routeEnd = (end) => {
    const a = d.route?.[end] || null;
    const iata =
      clean(a?.iata) ||
      (/^[A-Z0-9]{3}$/i.test(String(a?.code || '')) &&
      String(a.code).length === 3
        ? clean(a.code)
        : null);
    const icao =
      clean(a?.icao) ||
      (String(a?.code || '').length === 4 ? clean(a.code) : null);
    return {
      code: clean(a?.code),
      iata,
      icao,
      name: clean(a?.name),
      nameZh:
        airportNameZh(iata) || airportNameZh(icao) || airportNameZh(a?.code),
      // R12：OurAirports additive 英文/坐标/跑道补充（中文名与上方可选链不变）。
      open:
        airportOpenInfo(iata) ||
        airportOpenInfo(icao) ||
        airportOpenInfo(a?.code),
      // AirLabs / AviationStack 代理可提供计划/实际/预计时刻；adsbdb/HexDB
      // 不提供时保持 null，UI 明确标注“源未提供”，不把估算冒充计划时刻。
      sched: clean(a?.sched) || null,
      actual: clean(a?.actual) || null,
      estimated: clean(a?.estimated) || null,
    };
  };
  return {
    icao24: hex,
    callsign: clean(d.callsign),
    flightNo: clean(d.callsign) || clean(d.registration),
    registration: clean(d.registration),
    typeCode: clean(d.typeCode),
    typeName: clean(d.typeName),
    typeFullName: clean(d.typeName) || clean(d.typeCode),
    ageYears: num(d.ageYears),
    // adsb.fi 只给首建年份，机龄按年份差估算；UI 显示“约 N 年”避免假精确。
    ageApproximate: d.ageApproximate === true,
    // R6：机型/航段的异步补全状态（pending/done/failed/none），
    // 详情卡据此显示 Loading / Unavailable+重试，而不是一律「源未提供」。
    enrichment: d.enrichment || null,
    airlineIcao,
    airlineName: airline?.name || clean(d.airline) || airlineIcao || null,
    airlineNameZh: airline?.short || null,
    logoUrl: airline?.icao ? `/assets/logos/${airline.icao}.png` : null,
    // 兼容旧消费方：photoUrl 指向 planespotters 上游 API（元数据经 /api/photo-meta 取）。
    photoUrl: remotePhotoUrl,
    photoCandidates,
    photoFamily: family,
    photoNoUv: noUv,
    origin: clean(d.origin),
    destination: clean(d.destination),
    originDetail: routeEnd('origin'),
    destinationDetail: routeEnd('destination'),
    squawk: clean(d.squawk),
    latitude: num(d.latitude),
    longitude: num(d.longitude),
    altitudeM,
    altitudeFt: altitudeM == null ? null : Math.round(altitudeM * 3.28084),
    speedKt: velocityMps == null ? null : Math.round(velocityMps * 1.943844),
    speedKmh: velocityMps == null ? null : Math.round(velocityMps * 3.6),
    verticalRateMps: num(d.verticalRateMps),
    trackDeg: num(d.track),
    onGround: d.onGround === true,
    phase: flightPhase({
      onGround: d.onGround === true,
      altitudeM,
      verticalRateMps: num(d.verticalRateMps),
    }),
    // 应答机/ADS-B 当前广播状态：只表示“这一轮广播了什么”，不等于事件结论。
    emergency: d.emergency ? { ...d.emergency } : null,
    emergencyBroadcast: clean(d.emergencyBroadcast),
    lastContactMs: num(d.lastContactAtMs),
    coast: d.stale === true,
    source: clean(d.source),
    sourceMode: clean(d.sourceMode),
    updatedMs: num(d.updatedMs),
    // R6：选中态涂装标注（机型近似 / 无贴图），缺失即 false，不编造。
    paintApproximate: d.paintApproximate === true,
    paintNoUv: d.paintNoUv === true,
    paintGuess: d.paintGuess === true,
  };
}

/**
 * 机场库按代码分片懒加载（OurAirports 静态库约 5 MB，不进首屏关键路径）。
 *
 * flightDetailModel() 保持同步：所需分片未到货时 open 字段为 null，详情卡
 * 先用占位符渲染。本 Promise resolve 后，调用方重算一次 flightDetailModel()
 * 即可拿到补齐了英文名/坐标/频率的模型。载入失败不抛异常：open 仍为 null，
 * 界面显示"源未提供"。
 * @param {Iterable<string|null|undefined>} codes 起降机场 IATA/ICAO（可含重复）
 * @returns {Promise<void>}
 */
export function loadAirportLibrary(codes) {
  return loadAirportShards(codes).then(() => undefined);
}

/** 缺失占位符（UI 与单测共用口径）。 */
export const DETAIL_PLACEHOLDER = '—';

/** 字段值 → 显示文本；null/undefined/空串 → 占位符。 */
export function detailText(value) {
  if (value == null) return DETAIL_PLACEHOLDER;
  const s = String(value).trim();
  return s ? s : DETAIL_PLACEHOLDER;
}

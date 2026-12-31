/**
 * 离线演示的极端飞行场景。
 *
 * 这些不是“真实航班复刻”：航路是合成的，用来稳定覆盖实机测试很难等到的
 * 场景（单发失效、火山灰、风切变复飞、爆炸性释压、极地备降、双发失效）。
 * 每个场景只借用公开调查报告中的“事件语义/阶段顺序”，不复制真实航迹。
 *
 * 公开素材：
 * - ATSB QF32：https://www.atsb.gov.au/publications/investigation_reports/2010/aair/ao-2010-089
 * - NTSB AL243：https://www.ntsb.gov/investigations/Pages/DCA88MA054.aspx
 * - NTSB UA1549：https://www.ntsb.gov/investigations/Pages/dca09ma026.aspx
 * - FAA AC 00-50A 低空风切变：https://rosap.ntl.bts.gov/view/dot/69875/dot_69875_DS1.pdf
 * - ICAO 应急下降/客舱失压：https://www.icao.int/filebrowser/download/92696?fid=92696
 * - UK CAA 火山灰：https://www.caa.co.uk/safety-initiatives/safety-projects/volcanic-ash/
 * - OurAirports 机场坐标：https://ourairports.com/data/
 */
import { EXTREME_AIRPORTS } from './extremeAirports.js';
import { clamp } from '../../geo/math.js';

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const EARTH_RADIUS_KM = 6371.0088;
/** ArcType.NONE 下长航段最大弦长（2 km 对应地球曲率弧矢 < 8 cm，且天然跨 180° 经线）。 */
const MAX_CHORD_KM = 2;
/** 计划航路总点数上限，避免洲际超长航线生成过多顶点。 */
const MAX_PATH_POINTS = 1800;

function vector(latitude, longitude) {
  const lat = latitude * RAD;
  const lon = longitude * RAD;
  const cosLat = Math.cos(lat);
  return [cosLat * Math.cos(lon), cosLat * Math.sin(lon), Math.sin(lat)];
}

function latLon([x, y, z]) {
  return {
    latitude: Math.atan2(z, Math.hypot(x, y)) * DEG,
    longitude: Math.atan2(y, x) * DEG,
  };
}

function slerp(a, b, t) {
  const va = vector(a.latitude, a.longitude);
  const vb = vector(b.latitude, b.longitude);
  const dot = Math.min(
    1,
    Math.max(-1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]),
  );
  const omega = Math.acos(dot);
  if (omega < 1e-9) return { latitude: a.latitude, longitude: a.longitude };
  const sinOmega = Math.sin(omega);
  const wa = Math.sin((1 - t) * omega) / sinOmega;
  const wb = Math.sin(t * omega) / sinOmega;
  return latLon([
    va[0] * wa + vb[0] * wb,
    va[1] * wa + vb[1] * wb,
    va[2] * wa + vb[2] * wb,
  ]);
}

function distanceKm(a, b) {
  const va = vector(a.latitude, a.longitude);
  const vb = vector(b.latitude, b.longitude);
  const dot = Math.min(
    1,
    Math.max(-1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]),
  );
  return Math.acos(dot) * EARTH_RADIUS_KM;
}

function bearing(a, b) {
  const lat1 = a.latitude * RAD;
  const lat2 = b.latitude * RAD;
  const dLon = (b.longitude - a.longitude) * RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * DEG + 360) % 360;
}

function airportWaypoint(code, altFt, speedKts, phase, event) {
  const airport = EXTREME_AIRPORTS[code];
  if (!airport) throw new Error(`unknown extreme-scenario airport ${code}`);
  return {
    code,
    latitude: airport.lat,
    longitude: airport.lon,
    altFt,
    speedKts,
    phase,
    event,
  };
}

function waypoint(latitude, longitude, altFt, speedKts, phase, event) {
  return { latitude, longitude, altFt, speedKts, phase, event };
}

/** 场景表；`durationSec` 是演示压缩后的播放时长，不是真实飞行时间。 */
const EXTREME_SCENARIOS = Object.freeze([
  {
    id: 'qf32-engine-failure',
    code: 'QF32',
    label: 'QF32 单发失效返场',
    caseName: 'Qantas 32 / ATSB AO-2010-089',
    flight: 'XTR1',
    typeCode: 'A388',
    airlineIcao: 'QFA',
    modelUrl: '/models/csl/types/a388.glb',
    summary: '起飞爬升中单发非包容失效，返场新加坡；演示 7700 + 返场航迹。',
    durationSec: 150,
    references: [
      'https://www.atsb.gov.au/publications/investigation_reports/2010/aair/ao-2010-089',
    ],
    waypoints: [
      airportWaypoint('SIN', 0, 0, '起飞', 'SIN departure'),
      waypoint(1.45, 104.25, 7000, 250, '爬升', 'climb through 7,000 ft'),
      waypoint(
        1.62,
        104.6,
        12000,
        250,
        '单发失效',
        'No.2 engine uncontained failure',
      ),
      waypoint(1.5, 104.8, 10000, 220, '转向返场', 'turn back toward SIN'),
      waypoint(1.42, 104.4, 6000, 180, '进近', 'return approach'),
      airportWaypoint('SIN', 0, 0, '落地', 'safe return'),
    ],
  },
  {
    id: 'ba9-volcanic-ash',
    code: 'BA9',
    label: 'BA9 火山灰全发熄火',
    caseName: 'British Airways 9 / UK CAA volcanic ash',
    flight: 'XTR2',
    typeCode: 'B744',
    airlineIcao: 'BAW',
    modelUrl: '/models/csl/types/b744.glb',
    summary:
      '巡航进入火山灰云，四发熄火后下降脱离并重启；演示火山灰绕飞/备降。',
    durationSec: 180,
    references: [
      'https://www.caa.co.uk/safety-initiatives/safety-projects/volcanic-ash/',
    ],
    waypoints: [
      airportWaypoint('LHR', 0, 0, '起飞', 'LHR departure'),
      waypoint(51.2, 0.5, 35000, 480, '巡航', 'cruise'),
      waypoint(45, 10, 35000, 480, '火山灰', 'volcanic ash encounter'),
      waypoint(
        30,
        70,
        20000,
        300,
        '发动机重启',
        'engines relight after ash exit',
      ),
      waypoint(0, 100, 15000, 280, '备降', 'divert to CGK'),
      airportWaypoint('CGK', 0, 0, '落地', 'precautionary landing'),
    ],
  },
  {
    id: 'sfo-windshear-go-around',
    code: 'SFO-GA',
    label: 'SFO 风切变复飞',
    caseName: 'FAA AC 00-50A low-level wind shear',
    flight: 'XTR3',
    typeCode: 'B738',
    airlineIcao: 'UAL',
    modelUrl: '/models/csl/types/b738.glb',
    summary: '短五边遭遇风切变，复飞爬升后等待；演示 go-around 与复飞航迹。',
    durationSec: 90,
    references: ['https://rosap.ntl.bts.gov/view/dot/69875/dot_69875_DS1.pdf'],
    waypoints: [
      airportWaypoint('SFO', 0, 0, '五边进近', 'final approach'),
      waypoint(37.62, -122.39, 3000, 160, '短五边', 'short final'),
      waypoint(
        37.63,
        -122.4,
        1000,
        150,
        '风切变',
        'windshear encounter / go-around',
      ),
      waypoint(37.66, -122.42, 2500, 180, '复飞爬升', 'go-around climb'),
      waypoint(37.65, -122.45, 8000, 220, '爬升', 'climb to safe altitude'),
      waypoint(37.64, -122.43, 10000, 240, '等待', 'hold'),
      airportWaypoint('SFO', 0, 0, '落地', 'second approach'),
    ],
  },
  {
    id: 'al243-explosive-decompression',
    code: 'AL243',
    label: 'AL243 爆炸性释压',
    caseName: 'Aloha Airlines 243 / NTSB DCA88MA054',
    flight: 'XTR4',
    typeCode: 'B738',
    airlineIcao: 'AAL',
    modelUrl: '/models/csl/types/b738.glb',
    summary: '24,000 ft 爆炸性释压，紧急下降到 10,000 ft 并备降 Kahului。',
    durationSec: 120,
    references: ['https://www.ntsb.gov/investigations/Pages/DCA88MA054.aspx'],
    waypoints: [
      airportWaypoint('ITO', 0, 0, '起飞', 'ITO departure'),
      waypoint(19.8, -155.2, 24000, 300, '爬升', 'climb to FL240'),
      waypoint(
        20.1,
        -155.5,
        24000,
        300,
        '爆炸性释压',
        'explosive decompression',
      ),
      waypoint(
        20.4,
        -156,
        10000,
        280,
        '紧急下降',
        'emergency descent to 10,000 ft',
      ),
      airportWaypoint('OGG', 0, 0, '备降', 'diversion to OGG'),
    ],
  },
  {
    id: 'polar-cabin-pressure',
    code: 'POLAR',
    label: '极地航路客舱失压',
    caseName: 'ICAO rapid decompression guidance',
    flight: 'XTR5',
    typeCode: 'B77W',
    airlineIcao: 'CCA',
    modelUrl: '/models/csl/types/b77w.glb',
    summary: '极地航路客舱失压，紧急下降并改航 Anchorage；覆盖海洋/极区备降。',
    durationSec: 180,
    references: ['https://www.icao.int/filebrowser/download/92696?fid=92696'],
    waypoints: [
      airportWaypoint('PEK', 0, 0, '起飞', 'PEK departure'),
      waypoint(45, 120, 35000, 470, '爬升', 'northbound climb'),
      waypoint(65, -160, 37000, 470, '极地巡航', 'polar cruise'),
      waypoint(63, -150, 25000, 400, '客舱失压', 'cabin pressure loss'),
      waypoint(61.5, -150, 10000, 300, '紧急下降', 'emergency descent'),
      airportWaypoint('ANC', 0, 0, '备降', 'divert to ANC'),
    ],
  },
  {
    id: 'ua1549-dual-engine',
    code: 'UA1549',
    label: 'UA1549 双发失效迫降',
    caseName: 'US Airways 1549 / NTSB DCA09MA026',
    flight: 'XTR6',
    typeCode: 'A320',
    airlineIcao: 'AWE',
    modelUrl: '/models/csl/types/a320csl.glb',
    summary: '起飞后双发失效，无动力滑翔并迫降水面；演示迫降航迹与 7700。',
    durationSec: 80,
    references: ['https://www.ntsb.gov/investigations/Pages/dca09ma026.aspx'],
    waypoints: [
      airportWaypoint('LGA', 0, 0, '起飞', 'LGA departure'),
      waypoint(40.8, -73.9, 3000, 180, '爬升', 'initial climb'),
      waypoint(
        40.85,
        -73.95,
        3000,
        170,
        '双发失效',
        'bird strike / dual engine loss',
      ),
      waypoint(40.8, -74.0, 1500, 150, '无动力滑翔', 'glide'),
      waypoint(40.75, -74.02, 0, 0, '迫降', 'ditching'),
    ],
  },
]);

export const EXTREME_ROUTES = Object.freeze(
  EXTREME_SCENARIOS.map((scenario) => {
    const first = scenario.waypoints[0];
    const last = scenario.waypoints[scenario.waypoints.length - 1];
    return {
      id: `EXT-${scenario.id.toUpperCase()}`,
      label: scenario.label,
      kind: 'waypoints',
      scenarioId: scenario.id,
      caseName: scenario.caseName,
      flight: scenario.flight,
      typeCode: scenario.typeCode,
      airlineIcao: scenario.airlineIcao,
      modelUrl: scenario.modelUrl,
      summary: scenario.summary,
      references: scenario.references,
      durationSec: scenario.durationSec,
      waypoints: scenario.waypoints,
      from: {
        iata: first.code || scenario.code,
        latitude: first.latitude,
        longitude: first.longitude,
      },
      to: {
        iata: last.code || scenario.code,
        latitude: last.latitude,
        longitude: last.longitude,
      },
    };
  }),
);

const _routeTableCache = new WeakMap();

function buildRouteTable(route) {
  const cached = _routeTableCache.get(route);
  if (cached) return cached;
  const points = route.waypoints || [];
  const segLens = [];
  const cumKm = [0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const seg = distanceKm(points[i - 1], points[i]);
    segLens.push(seg);
    total += seg;
    cumKm.push(total);
  }
  const table = { points, segLens, cumKm, total };
  _routeTableCache.set(route, table);
  return table;
}

function rawSampleAtKm(table, targetKm) {
  const { points, segLens, cumKm, total } = table;
  if (points.length < 2 || total < 1e-6) {
    const p = points[0];
    return { ...p, segmentIndex: 0, local: 0, segKm: 0, from: p, to: p };
  }
  const dist = clamp(targetKm, 0, total);
  let index = points.length - 2;
  for (let i = 0; i < segLens.length; i++) {
    if (cumKm[i + 1] >= dist) {
      index = i;
      break;
    }
  }
  const from = points[index];
  const to = points[index + 1];
  const seg = Math.max(segLens[index], 1e-6);
  const local = clamp((dist - cumKm[index]) / seg, 0, 1);
  const geo = slerp(from, to, local);
  return {
    ...geo,
    altFt: from.altFt + (to.altFt - from.altFt) * local,
    speedKts: from.speedKts + (to.speedKts - from.speedKts) * local,
    phase: local >= 0.999 ? to.phase : from.phase,
    event: local >= 0.999 ? to.event : from.event,
    segmentIndex: index,
    local,
    segKm: seg,
    from,
    to,
  };
}

/** 场景航路总长度（km），给限幅/进度使用。 */
export function scenarioPathLengthKm(route) {
  return buildRouteTable(route).total;
}

/**
 * 场景在归一化进度 `t` 处的航路采样。
 * 在内部航路拐点前后小范围做二次圆角混合，消除折线拐点生硬跳变。
 */
export function scenarioSample(route, t) {
  const table = buildRouteTable(route);
  const { points, segLens, cumKm, total } = table;
  if (points.length < 2) return null;
  if (total < 1e-6) {
    const p = points[0];
    return { ...p, progress: 0, segmentIndex: 0, rateFpm: 0 };
  }
  const progress = clamp(Number.isFinite(t) ? t : 0, 0, 1);
  const target = total * progress;
  const raw = rawSampleAtKm(table, target);

  // 对中间拐点（非起终点）在前后半宽 filletKm 内做球面平滑圆角：
  // 半径上限控制在 5 km 或邻段 12%，既圆滑拐点又不改变直飞段语义。
  let geo = { latitude: raw.latitude, longitude: raw.longitude };
  let altFt = raw.altFt;
  let speedKts = raw.speedKts;
  for (let k = 1; k < points.length - 1; k++) {
    const cornerKm = cumKm[k];
    const filletKm = Math.min(5, segLens[k - 1] * 0.12, segLens[k] * 0.12);
    if (filletKm <= 0.05) continue;
    const d = target - cornerKm;
    if (Math.abs(d) < filletKm) {
      const u = (d + filletKm) / (2 * filletKm);
      const enterPt = rawSampleAtKm(table, cornerKm - filletKm);
      const exitPt = rawSampleAtKm(table, cornerKm + filletKm);
      // 二次 Bezier 风格球面混合：先分别向拐点插值，再二次混合。
      const q0 = slerp(enterPt, points[k], u);
      const q1 = slerp(points[k], exitPt, u);
      geo = slerp(q0, q1, u);
      const alt0 = enterPt.altFt + (points[k].altFt - enterPt.altFt) * u;
      const alt1 = points[k].altFt + (exitPt.altFt - points[k].altFt) * u;
      altFt = alt0 + (alt1 - alt0) * u;
      const spd0 =
        enterPt.speedKts + (points[k].speedKts - enterPt.speedKts) * u;
      const spd1 =
        points[k].speedKts + (exitPt.speedKts - points[k].speedKts) * u;
      speedKts = spd0 + (spd1 - spd0) * u;
      break;
    }
  }

  const segSec = Math.max(1, (route.durationSec || 120) * (raw.segKm / total));
  const rateFpm = (raw.to.altFt - raw.from.altFt) / (segSec / 60);
  return {
    ...geo,
    altFt,
    speedKts,
    phase: raw.phase,
    event: raw.event,
    progress,
    segmentIndex: raw.segmentIndex,
    rateFpm,
    from: raw.from,
    to: raw.to,
  };
}

/** 场景在进度 `t` 处的切线航迹角（自北顺时针）。 */
export function scenarioTrackAt(route, t) {
  const eps = 0.002;
  const a = scenarioSample(route, clamp(t - eps, 0, 1));
  const b = scenarioSample(route, clamp(t + eps, 0, 1));
  if (!a || !b) return 0;
  if (distanceKm(a, b) < 1e-6) {
    const sample = scenarioSample(route, t);
    return sample?.to?.code ? bearing(sample.from, sample.to) : bearing(a, b);
  }
  return bearing(a, b);
}

/**
 * 自适应弦长采样完整航路（供 ArcType.NONE 使用）：
 * 保证相邻点弦长不超过 `maxChordKm`（默认 2 km，长航线按总长均摊到 MAX_PATH_POINTS 上限），
 * 并在拐点圆角区加密采样使转弯弧线圆润。
 */
export function scenarioPathPositions(route, countOrOptions = {}) {
  const totalKm = scenarioPathLengthKm(route);
  if (typeof countOrOptions === 'number') {
    const n = Math.max(
      2,
      Math.min(MAX_PATH_POINTS, Math.trunc(countOrOptions)),
    );
    const out = [];
    for (let i = 0; i < n; i++) {
      const sample = scenarioSample(route, i / (n - 1));
      if (sample) {
        out.push({
          latitude: sample.latitude,
          longitude: sample.longitude,
          altFt: sample.altFt,
        });
      }
    }
    return out;
  }

  const maxChordKm = Math.max(
    0.2,
    Number(countOrOptions.maxChordKm) || MAX_CHORD_KM,
  );
  const maxPoints = Math.max(
    16,
    Math.min(
      MAX_PATH_POINTS,
      Number(countOrOptions.maxPoints) || MAX_PATH_POINTS,
    ),
  );
  const baseSteps = clamp(Math.ceil(totalKm / maxChordKm), 48, maxPoints - 1);
  const out = [];
  for (let i = 0; i <= baseSteps; i++) {
    const sample = scenarioSample(route, i / baseSteps);
    if (sample) {
      out.push({
        latitude: sample.latitude,
        longitude: sample.longitude,
        altFt: sample.altFt,
      });
    }
  }
  return out;
}

/** 所有公开素材 URL（报告与来源清单共用）。 */
export function scenarioReferenceUrls() {
  return [...new Set(EXTREME_SCENARIOS.flatMap((item) => item.references))];
}

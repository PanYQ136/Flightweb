/**
 * 离线演示机队（指导文件 §3.6 / §7 交付自签第 2 条）。
 *
 * 为什么存在：实时态首帧依赖上游 OpenSky 往返（实测 36 s），断网或代理缺失时
 * 整页无数据。演示机队让页面在 0 网络下 3 s 内出图。
 *
 * 形态：产出 readsb 形态（`{ now, ac: [...] }`），走 `readsbSnapshot` 解析，
 * 与军用源同一条链路，因此机型（`t`）、注册号（`r`）都能进入模型选择。
 *
 * 位置模型：12 条真实航路的大圆插值 + 纯时间函数。任意时刻重算都一致，
 * 长跑不累积漂移；帧粒度量化到 30 s，与实时轮询节奏一致。
 *
 * 契约与物理的一处已知取舍（写进 README 已知边界）：
 * 320 架 × 真实航路时长（1.5–13 h）的自然到达率约 0.01 架/秒，凑不出
 * "每 30 s 落地 2 架"。所以落地是**调度事件**：每帧按帧号轮转挑 2 架民航机，
 * 该帧呈现落地形态（航路终点机场、alt_baro='ground'、gs≈0、下降率 -1200 fpm），
 * 下一帧恢复巡航。其余 318 架严格按 420–520 kt 沿航路推进。
 */
import { AIRLINES } from '../../domain/airlineRegistry.js';
import {
  ATTITUDE_ROUTES,
  DEMO_ROUTES,
  greatCircleDistanceKm,
  greatCirclePoint,
  greatCircleTrack,
  orbitDurationSec,
  orbitPoint,
  orbitTrack,
} from './routes.js';
import {
  EXTREME_ROUTES,
  scenarioPathLengthKm,
  scenarioSample,
  scenarioTrackAt,
} from './extremeScenarios.js';
import { ATTITUDE_MANEUVERS } from './attitudeManeuvers.js';

/** 演示契约常量：验收脚本与 README 参数表都引用这一份，避免两处漂移。 */
export const DEMO_CONTRACT = Object.freeze({
  frameSec: 30,
  historyFrames: 5,
  speedKts: Object.freeze([420, 520]),
  cruiseKm: Object.freeze([9, 12]),
  groundShare: 0.05,
  emergencyShare: 0.03,
  militaryShare: 0.08,
  landingsPerFrame: 2,
  jitterDeg: 0.01,
});

const DEMO_FRAME_SEC = DEMO_CONTRACT.frameSec;

/** 演示轨迹回填：整趟当前航段，15 s 一点。跟踪层默认显示从起点到当前，
 *  3 s 一点的旧 10 分钟采样既看不出全程，又会在长航段撑爆渲染预算。 */
const DEMO_TRACK_STEP_SEC = 15;
/** 跟踪层按 now−30 s 渲染；回填端点再退 1 s，避免线头跑到机头前面。 */
const DEMO_TRACK_DISPLAY_LAG_SEC = 31;

/** 长途机型池：跨洋/洲际航路用它，避免出现 ATR-72 飞 PVG–LAX 这种组合。 */
const LONG_HAUL_TYPES = Object.freeze([
  'A359',
  'B77W',
  'B789',
  'A388',
  'B744',
  'B763',
  'B752',
  'A321',
  'B38M',
]);

/** 短程机型池：区域航路用它，覆盖窄体、支线与涡桨。
 *  R6：C919/A220 无专用资产（exact=false → a320 代表几何），
 *  作为"选中态家族近似涂装"验收的确定性合成目标。 */
const SHORT_HAUL_TYPES = Object.freeze([
  'B738',
  'A20N',
  'A321',
  'B38M',
  'A21N',
  'E190',
  'CRJ9',
  'B752',
  'AT72',
  'C919',
  'A220',
]);

/** R6：近似机型固定配 manifest 内有 a320 涂装的航司，保证验收可复现。 */
const APPROX_TYPES = Object.freeze(['C919', 'A220']);
const APPROX_AIRLINE_ICAO = 'CCA';

/**
 * 涂装验收固定探针：从现有民航机位里替换 6 架，不改机队总数。
 * 这些 (family, airline) 组合在 public/models/liveries 下有真实 GLB，
 * 避免随机机队偶尔凑不齐五家航司导致 verify:livery 假失败。
 */
const LIVERY_PROBES = Object.freeze([
  {
    flight: 'CCA1001',
    typeCode: 'B77W',
    airline: 'CCA',
    registration: 'B-TEST1',
  },
  {
    flight: 'AAL1002',
    typeCode: 'B738',
    airline: 'AAL',
    registration: 'N-TEST2',
  },
  {
    flight: 'UAE1003',
    typeCode: 'B77W',
    airline: 'UAE',
    registration: 'A6-TEST3',
  },
  {
    flight: 'DAL1004',
    typeCode: 'B738',
    airline: 'DAL',
    registration: 'N-TEST4',
  },
  {
    flight: 'JAL1005',
    typeCode: 'B77W',
    airline: 'JAL',
    registration: 'JA-TEST5',
  },
  {
    flight: 'CCA1006',
    typeCode: 'C919',
    airline: 'CCA',
    registration: 'B-TEST6',
  },
]);

/** 军航机型池：全部落在 `AIRCRAFT_TYPES` 的 fighter family（f15 底模）。 */
const MILITARY_TYPES = Object.freeze([
  'F16',
  'F18',
  'F22',
  'F35',
  'SU27',
  'SU30',
  'SU35',
  'MIG29',
  'T38',
  'B52',
  'C130',
  'C17',
  'K35R',
  'E3TF',
  'P8',
  'U2',
  'MQ9',
]);

/** 军航运营商：军机不挂民航涂装，operator 用军种名而不是航司名。 */
const MILITARY_OPERATORS = Object.freeze([
  'US Air Force',
  'US Navy',
  'US Army',
  'Royal Air Force',
  'Armée de l’Air',
  'Russian Air Force',
  'PLA Air Force',
  'Indian Air Force',
  'RAAF',
  'JASDF',
  'Luftwaffe',
  'Israeli Air Force',
]);

/** 注册号国别前缀：让演示数据看起来像真的，而不是 `XX-1234` 这种占位串。 */
const REG_PREFIX = Object.freeze({
  CN: 'B-',
  HK: 'B-H',
  MO: 'B-M',
  TW: 'B-',
  US: 'N',
  CA: 'C-',
  GB: 'G-',
  DE: 'D-A',
  FR: 'F-G',
  NL: 'PH-',
  IE: 'EI-',
  ES: 'EC-',
  IT: 'I-',
  PT: 'CS-',
  CH: 'HB-',
  AT: 'OE-',
  SE: 'SE-',
  NO: 'LN-',
  FI: 'OH-',
  DK: 'OY-',
  PL: 'SP-',
  CZ: 'OK-',
  TR: 'TC-',
  RU: 'RA-',
  JP: 'JA',
  KR: 'HL',
  SG: '9V-',
  MY: '9M-',
  TH: 'HS-',
  VN: 'VN-',
  ID: 'PK-',
  PH: 'RP-C',
  IN: 'VT-',
  AE: 'A6-',
  QA: 'A7-',
  SA: 'HZ-',
  IL: '4X-',
  AU: 'VH-',
  NZ: 'ZK-',
  BR: 'PR-',
  AR: 'LV-',
  MX: 'XA-',
  CL: 'CC-',
  ZA: 'ZS-',
  EG: 'SU-',
  ET: 'ET-',
  KE: '5Y-',
  NG: '5N-',
  MA: 'CN-',
});

const pad = (value, width) => String(value).padStart(width, '0');

/**
 * 民航 ICAO24：6 位十六进制。刻意避开 `ae` 前缀——那是美军号段，
 * 验收脚本用它区分军航与民航，随机串撞上会把断言打歪。
 */
function civilHex(rand) {
  const value = pad(Math.floor(rand() * 0xffffff).toString(16), 6);
  return value.startsWith('ae') ? `a1${value.slice(2)}` : value;
}

/** mulberry32：确定性伪随机，同一个 seed 每次得到同一支机队。 */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AIRLINE_LIST = Object.values(AIRLINES);
const KM_PER_KT_HOUR = 1.852;

function registrationFor(airline, serial) {
  const prefix =
    (airline?.country && REG_PREFIX[airline.country]) ||
    `${airline?.iata || 'XX'}-`;
  return `${prefix}${pad(serial, 4)}`;
}

/** 军机注册号：美军用序列号风格，其余用国别 + 序号，避免和民航注册号撞形。 */
function militaryRegistration(rand, serial) {
  return `AF ${pad(60 + Math.floor(rand() * 30), 2)}-${pad(serial, 4)}`;
}

/**
 * 帧号 → 落地下标。抽出来是为了让 `demoSnapshot` 与验收脚本对同一套
 * 落地调度有唯一实现：第 `frame` 帧落地的是民航池里第 `frame*2`、
 * `frame*2+1` 两架。
 */
function landingIndices(frameIndex, civilCount) {
  if (!Number.isFinite(civilCount) || civilCount <= 0) return [];
  const base = Math.trunc(frameIndex) * DEMO_CONTRACT.landingsPerFrame;
  const out = [];
  for (let k = 0; k < DEMO_CONTRACT.landingsPerFrame; k++) {
    // 历史帧可能是负帧号（页面刚加载时回看），取模要走非负分支。
    out.push((((base + k) % civilCount) + civilCount) % civilCount);
  }
  return out;
}

/** 洗牌：用同一条 seeded 随机流，让"哪些机是地面/军航/紧急"与 seed 绑定。 */
function shuffledIndices(count, rand) {
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  return order;
}

/**
 * Build the immutable fleet definition once; positions are a pure function of
 * the frame index, so repeated polls agree with each other.
 */
export function createDemoFleet({
  count = 320,
  seed = 0x5eed,
  showcaseTypes = null,
  showcaseAirlines = null,
} = {}) {
  const rand = seeded(seed);
  // 落地机本身也算"地面"——每帧固定有 landingsPerFrame 架落在地面，
  // 所以固定停机位只补剩余份额，让总数精确等于 round(count*5%)。
  const groundCount = Math.max(
    0,
    Math.round(count * DEMO_CONTRACT.groundShare) -
      DEMO_CONTRACT.landingsPerFrame,
  );
  const militaryCount = Math.round(count * DEMO_CONTRACT.militaryShare);
  const emergencyCount = Math.round(count * DEMO_CONTRACT.emergencyShare);
  const order = shuffledIndices(count, rand);
  const roleOf = new Array(count).fill('civil');
  for (let k = 0; k < order.length; k++) {
    if (k < groundCount) roleOf[order[k]] = 'ground';
    else if (k < groundCount + militaryCount) roleOf[order[k]] = 'military';
  }

  const routeMetrics = DEMO_ROUTES.map((route) => ({
    lengthKm:
      route.kind === 'orbit'
        ? 2 * Math.PI * route.radiusKm
        : route.kind === 'waypoints' || route.kind === 'maneuver'
          ? scenarioPathLengthKm(route)
          : greatCircleDistanceKm(route.from, route.to),
    durationSec:
      (route.kind === 'waypoints' || route.kind === 'maneuver') &&
      Number.isFinite(route.durationSec)
        ? route.durationSec
        : null,
  }));
  // 极端场景与姿态机动只由固定探针和动态模拟器使用；普通机队仍只分配
  // 常规/小圆盘旋航路，否则 1000 架会有一大截去飞“单发失效/螺旋”航路。
  const fleetRoutes = DEMO_ROUTES.filter(
    (route) => route.kind !== 'waypoints' && route.kind !== 'maneuver',
  );

  const fleet = [];
  let emergencyAssigned = 0;
  let civilRank = 0;
  for (let i = 0; i < count; i++) {
    const role = roleOf[i];
    const route = fleetRoutes[i % fleetRoutes.length];
    const routeIndex = DEMO_ROUTES.indexOf(route);
    const lengthKm = routeMetrics[routeIndex].lengthKm;
    const longHaul = lengthKm > 2500;
    // 速度/巡航高度按契约取，不跟随机型手册值：演示要展示的是"契约形状"，
    // 一个 AT72 挂 275 kt 会直接把测速断言打成 fail。
    const speedKts =
      DEMO_CONTRACT.speedKts[0] +
      Math.floor(
        rand() * (DEMO_CONTRACT.speedKts[1] - DEMO_CONTRACT.speedKts[0] + 1),
      );
    // 巡航高度先内缩 50 m 再取整到 100 ft：直接取边界再 round 会把
    // 9 km 压成 8.99 km、12 km 顶到 12.01 km，测高度断言就会踩线失败。
    const cruiseM =
      (DEMO_CONTRACT.cruiseKm[0] +
        0.05 +
        rand() *
          (DEMO_CONTRACT.cruiseKm[1] - DEMO_CONTRACT.cruiseKm[0] - 0.1)) *
      1000;
    const durationSec =
      routeMetrics[routeIndex].durationSec ??
      (lengthKm / (speedKts * KM_PER_KT_HOUR)) * 3600;
    const base = {
      hex: '',
      flight: '',
      typeCode: '',
      registration: '',
      operator: '',
      routeIndex,
      route,
      lengthKm,
      longHaul,
      speedKts,
      cruiseFt: Math.round(cruiseM / 0.3048 / 100) * 100,
      durationSec,
      progress0: rand(),
      rateFpm: Math.round(rand() * 1600 - 800),
      emergency: false,
      military: false,
      ground: false,
      landingRank: null,
      /** 固定地面机的停机位偏移（度）与滑行航迹。 */
      standOffset: null,
      groundTrack: Math.round(rand() * 3600) / 10,
      groundSpeedKts: 5 + Math.floor(rand() * 20),
    };

    if (role === 'ground') {
      // 地面机停在航路起点机场的停机坪上：位置在机场 ±0.01° 内，
      // 保证「ground 渲染 / 地面吸附 / 低空剔除」这几条路径都被覆盖。
      const standLat = route.from.latitude + (rand() * 2 - 1) * 0.01;
      const standLon = route.from.longitude + (rand() * 2 - 1) * 0.01;
      const airline = AIRLINE_LIST[Math.floor(rand() * AIRLINE_LIST.length)];
      const serial = 1 + Math.floor(rand() * 9899);
      const typeCode =
        SHORT_HAUL_TYPES[Math.floor(rand() * SHORT_HAUL_TYPES.length)];
      fleet.push({
        ...base,
        hex: civilHex(rand),
        flight: `${airline.icao}${100 + Math.floor(rand() * 8900)}`,
        typeCode,
        registration: registrationFor(airline, serial),
        operator: airline.name,
        ground: true,
        standOffset: { latitude: standLat, longitude: standLon },
      });
      continue;
    }

    if (role === 'military') {
      const typeCode =
        MILITARY_TYPES[Math.floor(rand() * MILITARY_TYPES.length)];
      const operator =
        MILITARY_OPERATORS[Math.floor(rand() * MILITARY_OPERATORS.length)];
      const serial = 1 + Math.floor(rand() * 9899);
      fleet.push({
        ...base,
        // 美军 ICAO24 号段以 ae 开头，验收脚本据此区分军航与民航。
        hex: `ae${pad(Math.floor(rand() * 0xffff).toString(16), 4)}`,
        flight: `REACH${100 + Math.floor(rand() * 800)}`,
        typeCode,
        registration: militaryRegistration(rand, serial),
        operator,
        military: true,
      });
      continue;
    }

    const pool = longHaul ? LONG_HAUL_TYPES : SHORT_HAUL_TYPES;
    const typeCode = pool[Math.floor(rand() * pool.length)];
    const airline = APPROX_TYPES.includes(typeCode)
      ? AIRLINE_LIST.find((a) => a.icao === APPROX_AIRLINE_ICAO) ||
        AIRLINE_LIST[Math.floor(rand() * AIRLINE_LIST.length)]
      : AIRLINE_LIST[Math.floor(rand() * AIRLINE_LIST.length)];
    const serial = 1 + Math.floor(rand() * 9899);
    const emergency = emergencyAssigned < emergencyCount;
    if (emergency) emergencyAssigned += 1;
    fleet.push({
      ...base,
      hex: civilHex(rand),
      flight: `${airline.icao}${100 + Math.floor(rand() * 8900)}`,
      typeCode,
      registration: registrationFor(airline, serial),
      operator: airline.name,
      emergency,
      landingRank:
        route.kind === 'orbit' || route.kind === 'waypoints' ? null : civilRank,
    });
    if (route.kind !== 'orbit' && route.kind !== 'waypoints') civilRank += 1;
  }

  // 涂装验收探针：替换前 5 个民航机位，总数与落地/军航分摊不变。
  const civilSlots = [];
  for (
    let i = 0;
    i < fleet.length && civilSlots.length < LIVERY_PROBES.length;
    i++
  ) {
    if (!fleet[i].ground && !fleet[i].military) civilSlots.push(i);
  }
  LIVERY_PROBES.forEach((probe, index) => {
    const slot = civilSlots[index];
    if (slot == null) return;
    const base = fleet[slot];
    const airline = AIRLINE_LIST.find((item) => item.icao === probe.airline);
    fleet[slot] = {
      ...base,
      hex: `a1d0${pad(index + 1, 2)}`,
      flight: probe.flight,
      typeCode: probe.typeCode,
      registration: probe.registration,
      operator: airline?.name || probe.airline,
      longHaul: probe.typeCode === 'B77W',
      emergency: false,
      landingRank: null,
      progress0: 0.15 + index * 0.17,
    };
  });

  // 姿态探针：固定 4 架，不参与落地下标/军航/地面调度。它们飞的是小圆盘旋
  // 航路，持续转弯，因此 `turnRateDps` 不会落进 0.4°/s 死区。
  ATTITUDE_ROUTES.forEach((route, index) => {
    fleet.push({
      hex: `a1a0${pad(index + 1, 2)}`,
      flight: route.flight,
      typeCode: route.typeCode,
      registration: `B-AT${pad(index + 1, 2)}`,
      airlineIcao: 'AAL',
      operator: 'Attitude Demo',
      routeIndex: DEMO_ROUTES.indexOf(route),
      route,
      lengthKm: 2 * Math.PI * route.radiusKm,
      longHaul: false,
      speedKts: route.speedKts,
      cruiseFt: route.cruiseFt,
      durationSec: orbitDurationSec(route.radiusKm, route.speedKts),
      progress0: route.progress0,
      rateFpm: route.rateFpm,
      emergency: false,
      military: false,
      ground: false,
      landingRank: null,
      standOffset: null,
      groundTrack: 0,
      groundSpeedKts: 0,
    });
  });

  // 姿态机动探针：螺旋、U 型俯冲、急转、八字等，固定 12 架。
  // 航路是密集 waypoint，`demoRow` 用 `scenarioSample` 取位置/高度/升降率。
  ATTITUDE_MANEUVERS.forEach((route, index) => {
    const maxAltFt = Math.max(...route.waypoints.map((point) => point.altFt));
    fleet.push({
      hex: `a1c0${pad(index + 1, 2)}`,
      flight: route.flight,
      typeCode: route.typeCode,
      registration: `B-AM${pad(index + 1, 2)}`,
      airlineIcao: 'AAL',
      operator: 'Attitude Demo',
      routeIndex: DEMO_ROUTES.indexOf(route),
      route,
      lengthKm: scenarioPathLengthKm(route),
      longHaul: false,
      speedKts: route.speedKts,
      cruiseFt: maxAltFt,
      durationSec: route.durationSec,
      progress0: (index * 0.07) % 1,
      rateFpm: 0,
      emergency: false,
      military: false,
      ground: false,
      landingRank: null,
      standOffset: null,
      groundTrack: 0,
      groundSpeedKts: 0,
    });
  });

  // 极端场景探针：固定 6 架，覆盖单发失效、火山灰、风切变复飞、爆炸性
  // 释压、极地备降、双发失效。它们不参与落地调度；呼号固定，验收脚本可直接查找。
  EXTREME_ROUTES.forEach((route, index) => {
    const maxAltFt = Math.max(...route.waypoints.map((point) => point.altFt));
    fleet.push({
      hex: `a1b0${pad(index + 1, 2)}`,
      flight: route.flight,
      typeCode: route.typeCode,
      registration: `B-XT${pad(index + 1, 2)}`,
      airlineIcao: route.airlineIcao,
      operator: 'Extreme Scenario Demo',
      routeIndex: DEMO_ROUTES.indexOf(route),
      route,
      lengthKm: scenarioPathLengthKm(route),
      longHaul: true,
      speedKts: route.waypoints[1]?.speedKts || 240,
      cruiseFt: maxAltFt,
      durationSec: route.durationSec,
      progress0: 0.08 + index * 0.13,
      rateFpm: 0,
      emergency: true,
      scenarioId: route.scenarioId,
      military: false,
      ground: false,
      landingRank: null,
      standOffset: null,
      groundTrack: 0,
      groundSpeedKts: 0,
    });
  });

  // 机型展示机队：`?showcase=1` 时每种近景机型各一架，低空巡航便于观察
  // 襟翼/起落架通道；不参与落地/军航调度，只用于应用内逐型实飞验收。
  if (Array.isArray(showcaseTypes)) {
    // A388 的底模没有独立姿态通道，原生动画在自家涂装 GLB 里；展示机队
    // 给它挂真实航司呼号，才能让涂装与内置动画一起进入应用内验收。
    // SU95 的 AFL_VTSM 涂装单文件 52 MB，会拖慢 63 型轮转，继续用 SHW 底模
    // （su95.poses.json 已有 61 节点原生通道）。
    const showcaseAirline = { A388: 'ANA', ...(showcaseAirlines || {}) };
    showcaseTypes.forEach((typeCode, index) => {
      const route = fleetRoutes[index % fleetRoutes.length];
      const routeIndex = DEMO_ROUTES.indexOf(route);
      const lengthKm = routeMetrics[routeIndex].lengthKm;
      const code = String(typeCode || '').toUpperCase();
      const airline = showcaseAirline[code] || 'SHW';
      fleet.push({
        hex: `a1e${pad(index, 3)}`,
        flight: `${airline}${pad(index, 3)}`,
        typeCode,
        registration: `B-SHW${pad(index, 2)}`,
        operator: 'Type Showcase',
        routeIndex,
        route,
        lengthKm,
        longHaul: false,
        speedKts: 250,
        // 900 m 左右：进入应用内低空襟翼档位（<1500 m），又不贴地。
        cruiseFt: 2950,
        durationSec:
          routeMetrics[routeIndex].durationSec ??
          (lengthKm / (250 * KM_PER_KT_HOUR)) * 3600,
        progress0: (index * 0.137) % 1,
        rateFpm: 0,
        emergency: false,
        military: false,
        ground: false,
        landingRank: null,
        standOffset: null,
        groundTrack: 0,
        groundSpeedKts: 0,
        showcase: true,
      });
    });
  }

  return fleet;
}

const frac = (value) => value - Math.floor(value);

/** 确定性抖动：同一 (hex, 帧) 永远得到同一偏移，重算不会漂。 */
function jitter(hex, frameIndex, salt) {
  let h = 0x811c9dc5 ^ (frameIndex * 2654435761);
  for (let i = 0; i < hex.length; i++)
    h = Math.imul(h ^ hex.charCodeAt(i), 16777619);
  h ^= salt * 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h >>> 0) / 4294967296) * 2 - 1;
}

/** 快照里两架落地机的判定集合（hex）。 */
export function landingHexes(fleet, frameIndex) {
  const pool = fleet.filter((item) => item.landingRank !== null);
  const indices = landingIndices(frameIndex, pool.length);
  return indices.map((index) => pool[index].hex);
}

/**
 * 航路在归一化进度 `progress` 处的几何/高度采样。
 * 从 `demoRow` 抽出，轨迹回填用同一套公式，避免两条路径各算一套。
 */
function demoPathSample(aircraft, progress) {
  const { route } = aircraft;
  const isOrbit = route.kind === 'orbit';
  const isWaypoints = route.kind === 'waypoints';
  const isManeuver = route.kind === 'maneuver';
  const usesWaypointPath = isWaypoints || isManeuver;
  const waypointSample = usesWaypointPath
    ? scenarioSample(route, progress)
    : null;
  const orbitAngle = progress * Math.PI * 2 * (route.direction || 1);
  const point = isOrbit
    ? orbitPoint(route.center, route.radiusKm, orbitAngle)
    : waypointSample
      ? waypointSample
      : greatCirclePoint(route.from, route.to, progress);
  if (!point) return null;
  const track = isOrbit
    ? orbitTrack(route.center, route.radiusKm, orbitAngle, route.direction)
    : usesWaypointPath
      ? scenarioTrackAt(route, progress)
      : greatCircleTrack(route.from, route.to, progress);
  return {
    point,
    track,
    altFt: waypointSample?.altFt ?? aircraft.cruiseFt,
    speedKts: waypointSample?.speedKts ?? aircraft.speedKts,
    rateFpm: waypointSample?.rateFpm ?? aircraft.rateFpm,
    waypointSample,
  };
}

/** 一架飞机在第 `frameIndex` 帧的 readsb 观测行。 */
function demoRow(aircraft, frameIndex, landingSet) {
  const jitterDeg = DEMO_CONTRACT.jitterDeg;
  const jLat = jitter(aircraft.hex, frameIndex, 1) * jitterDeg;
  const jLon = jitter(aircraft.hex, frameIndex, 2) * jitterDeg;
  const seenPos = Math.round(jitter(aircraft.hex, frameIndex, 3) * 1.5 + 1.5);
  const { route } = aircraft;

  if (aircraft.ground) {
    return {
      hex: aircraft.hex,
      flight: aircraft.flight,
      t: aircraft.typeCode,
      r: aircraft.registration,
      ownOp: aircraft.operator,
      airlineIcao: aircraft.airlineIcao,
      lat: round5(aircraft.standOffset.latitude + jLat),
      lon: round5(aircraft.standOffset.longitude + jLon),
      alt_baro: 'ground',
      alt_geom: Math.round(10 + Math.abs(jLat) * 1000),
      gs: aircraft.groundSpeedKts,
      track: aircraft.groundTrack,
      baro_rate: 0,
      seen: 0,
      seen_pos: seenPos,
      category: null,
      squawk: aircraft.emergency ? '7700' : null,
    };
  }

  const elapsedSec = frameIndex * DEMO_FRAME_SEC;
  const landed = landingSet.has(aircraft.hex);
  const progress = landed
    ? 1
    : frac(aircraft.progress0 + elapsedSec / aircraft.durationSec);
  const sample = demoPathSample(aircraft, progress);
  if (!sample) return null;
  const { point, track, altFt, speedKts, rateFpm, waypointSample } = sample;
  const isManeuver = route.kind === 'maneuver';
  return {
    hex: aircraft.hex,
    flight: aircraft.flight,
    t: aircraft.typeCode,
    r: aircraft.registration,
    ownOp: aircraft.operator,
    airlineIcao: aircraft.airlineIcao,
    lat: round5(point.latitude + jLat),
    lon: round5(point.longitude + jLon),
    alt_baro: landed ? 'ground' : Math.round(altFt),
    alt_geom: landed
      ? Math.round(aircraft.cruiseFt * 0.001) + 20
      : Math.round(altFt * 1.02),
    gs: landed ? 5 + Math.abs(Math.round(jLat * 100)) : Math.round(speedKts),
    track: Math.round(track * 10) / 10,
    baro_rate: landed ? -1200 : Math.round(rateFpm),
    seen: 0,
    seen_pos: seenPos,
    category: null,
    // 仅离线演示的机动探针：渲染层据此放宽视觉姿态限幅。
    aerobatic: isManeuver,
    // 7700 用 Mode A 码表达；readsb 的 emergency 字段一并给出，
    // 让 `aircraftEmergency` 的两条识别路径（squawk / ads-b）都走一遍。
    squawk: aircraft.emergency ? '7700' : normalSquawk(aircraft.hex),
    emergency: aircraft.emergency ? 'general' : undefined,
    ...(aircraft.scenarioId
      ? {
          scenario: aircraft.scenarioId,
          phase: waypointSample?.phase ?? null,
          event: waypointSample?.event ?? null,
        }
      : {}),
  };
}

const round5 = (value) => Math.round(value * 1e5) / 1e5;

/** 常规 Mode A 码：四位八进制，前导 1–4，避免撞上 7500/7600/7700 段。 */
function normalSquawk(hex) {
  const digits = hex.replace(/[^0-9a-f]/g, '');
  const seed = parseInt(digits.slice(-4), 16) || 1;
  // Mode A 是八进制，所以按 12 bit 截断后以 8 进制补零，不能直接拼十进制。
  return `1${(seed & 0o3777).toString(8).padStart(3, '0')}`;
}

/** 最近 `DEMO_CONTRACT.historyFrames` 帧的帧台账（含当前帧，末位是当前帧）。 */
function frameHistory(fleet, frameIndex, groundCount) {
  const pool = fleet.filter((item) => item.landingRank !== null);
  const frames = [];
  for (let back = DEMO_CONTRACT.historyFrames - 1; back >= 0; back--) {
    const frame = frameIndex - back;
    const landed = landingIndices(frame, pool.length).map((index) => ({
      hex: pool[index].hex,
      flight: pool[index].flight,
      route: pool[index].route.id,
    }));
    frames.push({
      frame,
      atSec: frame * DEMO_FRAME_SEC,
      aircraftCount: fleet.length,
      onGround: groundCount + landed.length,
      landed,
    });
  }
  return frames;
}

/**
 * Snapshot in readsb shape. `startedAt` anchors the frame clock so the fleet is
 * reproducible across reloads within one page session.
 */
export function demoSnapshot({
  now = Date.now(),
  startedAt = now,
  count = 320,
  seed = 0x5eed,
  fleet,
} = {}) {
  const aircraft = fleet ?? createDemoFleet({ count, seed });
  const elapsedSec = Math.max(0, (now - startedAt) / 1000);
  // 帧量化：帧内位置恒定，与 30 s 轮询节奏一致；也让"历史 5 帧"有明确边界。
  const frameIndex = Math.floor(elapsedSec / DEMO_FRAME_SEC);
  const landingSet = new Set(landingHexes(aircraft, frameIndex));
  const groundCount = aircraft.filter((item) => item.ground).length;
  return {
    now: Math.floor(now / 1000),
    ac: aircraft.map((item) => demoRow(item, frameIndex, landingSet)),
    frame: frameIndex,
    frameSec: DEMO_FRAME_SEC,
    history: frameHistory(aircraft, frameIndex, groundCount),
  };
}

/**
 * 离线演示的轨迹库替身：按航路时间函数回采当前整趟航段（普通航路从起点
 * progress=0 到当前；orbit 回采完整一圈），生成连续、无 30 s 帧跳的
 * OpenSky track 行。仅用于选中机的尾迹回填，不参与机队快照。
 *
 * 行格式：`[epochSec, lat, lon, baroAltM, trueTrack, onGround]`。
 * 普通航路只取当前圈（跨圈会从目的地跳回起点）；orbit 允许绕圈。
 *
 * @param {Array<object>} fleet - createDemoFleet 产出的机队定义。
 * @param {string} reference - icao24 / hex。
 * @param {{nowMs?: number, startedAtMs?: number, stepSec?: number}} [options]
 * @returns {Array<Array<number|boolean>>}
 */
export function demoTrackHistory(
  fleet,
  reference,
  {
    nowMs = Date.now(),
    startedAtMs = nowMs,
    stepSec = DEMO_TRACK_STEP_SEC,
  } = {},
) {
  const hex = String(reference ?? '')
    .trim()
    .toLowerCase();
  const aircraft = fleet.find((item) => item.hex.toLowerCase() === hex);
  if (!aircraft || aircraft.ground || !(stepSec > 0)) return [];

  const nowElapsedSec = Math.max(0, (nowMs - startedAtMs) / 1000);
  // 启动最初 31 s 还没有可退的显示时差：0..1 s 冷启动固定取 endSec=0
  // （立即给出当前帧位置或此前连续历史，避免返回 [] 触发冷启动竞态）；
  // 1..32 s 先退至 1 s，满 32 s 后固定退 31 s，线头贴在 now−30 s 机身后。
  const lagSec =
    nowElapsedSec <= 1
      ? nowElapsedSec
      : Math.min(DEMO_TRACK_DISPLAY_LAG_SEC, Math.max(1, nowElapsedSec - 1));
  const endSec = nowElapsedSec - lagSec;
  const isOrbit = aircraft.route.kind === 'orbit';
  const rawEnd = aircraft.progress0 + endSec / aircraft.durationSec;
  const currentLap = Math.floor(rawEnd + 1e-9);
  // 普通航路：当前圈的 progress=0 就是这趟航班的起点，即使它在页面打开
  // 之前就已经起飞；orbit 没有“起点”，回采完整一圈。
  const startSec = isOrbit
    ? endSec - aircraft.durationSec
    : (currentLap - aircraft.progress0) * aircraft.durationSec;

  // 落地是演示的调度事件；此刻正落地的飞机没有连续空中轨迹，宁可不画。
  const nowFrame = Math.floor(nowElapsedSec / DEMO_FRAME_SEC);
  if (landingHexes(fleet, nowFrame).includes(aircraft.hex)) return [];

  const rows = [];
  const pushSample = (sec) => {
    const raw = aircraft.progress0 + sec / aircraft.durationSec;
    let progress;
    if (isOrbit) {
      progress = frac(raw);
    } else {
      // 普通航路按圈回绕；只回填当前这一圈，避免目的地→起点的大跳线。
      if (Math.floor(raw + 1e-9) !== currentLap) return;
      progress = raw - currentLap;
    }
    const sample = demoPathSample(aircraft, progress);
    if (!sample) return;
    rows.push([
      (startedAtMs + sec * 1000) / 1000,
      sample.point.latitude,
      sample.point.longitude,
      sample.altFt * 0.3048,
      sample.track,
      false,
    ]);
  };

  for (let sec = startSec; sec < endSec; sec += stepSec) pushSample(sec);
  // 精确落在显示时差端点，避免最后一个 15 s 采样留下可见缺口。
  pushSample(endSec);
  return rows;
}

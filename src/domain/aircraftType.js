/**
 * ICAO type designator → aircraft family → 3D model asset.
 *
 * Why this exists: `aircraftClass.js` answers "which silhouette class", which is
 * enough for a 2D icon but not for "show me an A321, not an A320". This table is
 * the type-level layer: it names the type, groups it into a family, and points
 * at the GLB that family renders with.
 *
 * Model policy (and its honest limit):
 *   - A family has one shared base GLB. A type is `exact` only when it either
 *     declares its own dedicated GLB or its family is a single-airframe family
 *     (A310, F15, Bell 206, etc.). Declaring `T(family, name)` alone must NOT be
 *     exact: its geometry is the family base, not necessarily that variant.
 *   - Types without a matching asset fall back to their silhouette class and are
 *     reported as `approximate: true`, so the UI can say "近似" instead of
 *     pretending an A330 is a 787.
 *   - Adding a real asset = add the model to `data/model-assets.json`, run
 *     `npm run build:model-assets`, then point the type at it here. No other
 *     code changes.
 */

import { MODEL_ASSETS } from './modelAssets.generated.js';

export { MODEL_ASSETS };

const FAMILIES = Object.freeze({
  a320: { model: 'a320', exact: true },
  a350: { model: 'a350', exact: true },
  a380: { model: 'a380', exact: true },
  b737: { model: 'b737', exact: true },
  b747: { model: 'b744', exact: true },
  b787: { model: 'b787', exact: true },
  a310: { model: 'a310', exact: true },
  a330: { model: 'a330', exact: true },
  a340: { model: 'a340', exact: true },
  b717: { model: 'b717', exact: true },
  b757: { model: 'b757', exact: true },
  b767: { model: 'b767', exact: true },
  b777: { model: 'b777', exact: true },
  bae146: { model: 'bae146', exact: true },
  rj: { model: 'bae146', exact: false },
  l410: { model: 'l410', exact: true },
  sf34: { model: 'sf34', exact: true },
  crj: { model: 'crj', exact: true },
  dash8: { model: 'dash8', exact: true },
  do328: { model: 'do328', exact: true },
  ejet: { model: 'ejet', exact: true },
  erj: { model: 'erj', exact: true },
  atr72: { model: 'at72', exact: true },
  c172: { model: 'c172', exact: true },
  citation2: { model: 'citation2', exact: true },
  bell206: { model: 'bell206', exact: true },
  ask21: { model: 'ask21', exact: true },
  f15: { model: 'f15', exact: true },
  mq9: { model: 'mq9', exact: true },
  atr: { model: 'atr72', exact: false },
  light: { model: 'c172', exact: false },
  bizjet: { model: 'citation2', exact: false },
  heli: { model: 'bell206', exact: false },
  glider: { model: 'ask21', exact: false },
  fighter: { model: 'f15', exact: false },
  uav: { model: 'mq9', exact: false },
  // Type-specific CSL hulls added 2026-11-25.
  at42: { model: 'at42', exact: true },
  dc10: { model: 'dc10', exact: true },
  f28: { model: 'f28', exact: true },
  js41: { model: 'js41', exact: true },
  md11: { model: 'md11', exact: true },
  md80: { model: 'md83', exact: false },
  // FR24 hulls added 2026-11-25.
  an225: { model: 'an225', exact: true },
  beluga: { model: 'beluga', exact: true },
  a220: { model: 'cs300', exact: false },
});

/**
 * Families whose base GLB is the only airframe in that family: every type
 * code in these families is that same airframe (A310, F15, Bell 206, ...).
 * These can honestly stay exact without an explicit `model` argument.
 */
const SINGLE_AIRFRAME_FAMILIES = new Set([
  'a310',
  'b717',
  'f15',
  'bell206',
  'ask21',
  'mq9',
  'citation2',
  'sf34',
  'l410',
  'f28',
  'js41',
  'dc10',
  'md11',
  'f50',
  'f70',
  'f100',
  'sb20',
  'at42',
  'an225',
  'beluga',
]);

const T = (family, name, model) => {
  const familyModel = FAMILIES[family]?.model ?? null;
  const dedicated = model != null || SINGLE_AIRFRAME_FAMILIES.has(family);
  return Object.freeze({
    family,
    name,
    model: model ?? familyModel,
    exact: dedicated && familyModel != null,
    /**
     * `dedicated` = its own GLB / single-airframe family;
     * `family`    = inherited family base (not a true variant);
     * `class`     = no family asset at all.
     */
    geometrySource: dedicated ? 'dedicated' : familyModel ? 'family' : 'class',
  });
};

export const AIRCRAFT_TYPES = Object.freeze({
  // ---------------- Airbus ----------------
  A318: T('a320', 'Airbus A318', 'a318'),
  A319: T('a320', 'Airbus A319', 'a319'),
  A320: T('a320', 'Airbus A320', 'a320csl'),
  A321: T('a320', 'Airbus A321', 'a321'),
  A19N: T('a320', 'Airbus A319neo'),
  A20N: T('a320', 'Airbus A320neo'),
  A21N: T('a320', 'Airbus A321neo'),
  A30B: T('a300', 'Airbus A300'),
  A306: T('a300', 'Airbus A300-600'),
  A310: T('a310', 'Airbus A310'),
  A332: T('a330', 'Airbus A330-200', 'a332'),
  A333: T('a330', 'Airbus A330-300', 'a333'),
  A337: T('a330', 'Airbus A330-700 BelugaXL'),
  A338: T('a330', 'Airbus A330-800'),
  A339: T('a330', 'Airbus A330-900'),
  A342: T('a340', 'Airbus A340-200', 'a342'),
  A343: T('a340', 'Airbus A340-300', 'a343'),
  A345: T('a340', 'Airbus A340-500', 'a345'),
  A346: T('a340', 'Airbus A340-600', 'a346'),
  A358: T('a350', 'Airbus A350-800'),
  A359: T('a350', 'Airbus A350-900', 'a359'),
  A35K: T('a350', 'Airbus A350-1000', 'a35k'),
  A388: T('a380', 'Airbus A380-800', 'a388'),
  A3ST: T('beluga', 'Airbus A300-600ST Beluga', 'beluga'),
  BCS1: T('a220', 'Airbus A220-100', 'cs100'),
  BCS3: T('a220', 'Airbus A220-300', 'cs300'),

  // ---------------- Boeing ----------------
  B703: T('b707', 'Boeing 707-300'),
  B712: T('b717', 'Boeing 717'),
  B722: T('b727', 'Boeing 727-200'),
  B732: T('b737', 'Boeing 737-200'),
  B733: T('b737', 'Boeing 737-300', 'b733'),
  B734: T('b737', 'Boeing 737-400', 'b734'),
  B735: T('b737', 'Boeing 737-500'),
  B736: T('b737', 'Boeing 737-600', 'b736'),
  B737: T('b737', 'Boeing 737-700', 'b737csl'),
  B738: T('b737', 'Boeing 737-800', 'b738'),
  B739: T('b737', 'Boeing 737-900', 'b739'),
  B37M: T('b737', 'Boeing 737 MAX 7'),
  B38M: T('b737', 'Boeing 737 MAX 8'),
  B39M: T('b737', 'Boeing 737 MAX 9'),
  B3XM: T('b737', 'Boeing 737 MAX 10'),
  B741: T('b747', 'Boeing 747-100'),
  B742: T('b747', 'Boeing 747-200'),
  B743: T('b747', 'Boeing 747-300'),
  B744: T('b747', 'Boeing 747-400', 'b744'),
  B748: T('b747', 'Boeing 747-8i', 'b748'),
  B752: T('b757', 'Boeing 757-200', 'b752'),
  B753: T('b757', 'Boeing 757-300', 'b753'),
  B762: T('b767', 'Boeing 767-200', 'b762'),
  B763: T('b767', 'Boeing 767-300', 'b763'),
  B764: T('b767', 'Boeing 767-400', 'b764'),
  B772: T('b777', 'Boeing 777-200', 'b772'),
  B773: T('b777', 'Boeing 777-300', 'b773'),
  B77L: T('b777', 'Boeing 777-200LR', 'b77l'),
  B77W: T('b777', 'Boeing 777-300ER', 'b77w'),
  B778: T('b777', 'Boeing 777-8'),
  B779: T('b777', 'Boeing 777-9'),
  B788: T('b787', 'Boeing 787-8', 'b788'),
  B789: T('b787', 'Boeing 787-9', 'b789'),
  B78X: T('b787', 'Boeing 787-10'),

  // ---------------- Embraer ----------------
  E110: T('emb120', 'Embraer EMB-110 Bandeirante'),
  E120: T('emb120', 'Embraer EMB-120 Brasilia'),
  E135: T('erj', 'Embraer ERJ-135', 'e135'),
  E145: T('erj', 'Embraer ERJ-145'),
  E170: T('ejet', 'Embraer E170', 'e170'),
  E175: T('ejet', 'Embraer E175'),
  E190: T('ejet', 'Embraer E190', 'e190'),
  E195: T('ejet', 'Embraer E195', 'e195'),
  E290: T('ejet', 'Embraer E190-E2'),
  E295: T('ejet', 'Embraer E195-E2'),
  E50P: T('bizjet', 'Embraer Phenom 100'),
  E55P: T('bizjet', 'Embraer Phenom 300'),
  E545: T('bizjet', 'Embraer Legacy 450'),
  E550: T('bizjet', 'Embraer Legacy 500'),

  // ---------------- Bombardier / De Havilland / ATR ----------------
  CRJ1: T('crj', 'Bombardier CRJ100'),
  CRJ2: T('crj', 'Bombardier CRJ200', 'crj2'),
  CRJ7: T('crj', 'Bombardier CRJ700', 'crj7'),
  CRJ9: T('crj', 'Bombardier CRJ900', 'crj9'),
  CRJX: T('crj', 'Bombardier CRJ1000', 'crjx'),
  DH8A: T('dash8', 'De Havilland Dash 8-100'),
  DH8B: T('dash8', 'De Havilland Dash 8-200'),
  DH8C: T('dash8', 'De Havilland Dash 8-300'),
  DH8D: T('dash8', 'De Havilland Dash 8-400'),
  DHC6: T('twinotter', 'De Havilland Twin Otter'),
  DHC7: T('dash7', 'De Havilland Dash 7'),
  D328: T('do328', 'Dornier 328', 'do328'),
  AT43: T('atr', 'ATR 42-300', 'at42'),
  AT45: T('atr', 'ATR 42-500', 'at42'),
  AT72: T('atr72', 'ATR 72-200', 'at72'),
  AT75: T('atr72', 'ATR 72-500'),
  AT76: T('atr72', 'ATR 72-600'),

  // ---------------- 中国 / 俄罗斯 ----------------
  AJ27: T('arj21', 'COMAC ARJ21'),
  AJ28: T('arj21', 'COMAC ARJ21-700'),
  C909: T('arj21', 'COMAC C909'),
  C919: T('c919', 'COMAC C919'),
  MA60: T('ma60', 'Xian MA60'),
  Y12: T('y12', 'Harbin Y-12'),
  SU95: T('ssj', 'Sukhoi Superjet 100'),
  RRJ95: T('ssj', 'Sukhoi Superjet 100'),
  T204: T('tu204', 'Tupolev Tu-204'),
  T214: T('tu204', 'Tupolev Tu-214'),
  T154: T('tu154', 'Tupolev Tu-154'),
  IL96: T('il96', 'Ilyushin Il-96'),
  IL76: T('il76', 'Ilyushin Il-76'),
  AN12: T('an12', 'Antonov An-12'),
  AN24: T('an24', 'Antonov An-24'),
  AN26: T('an26', 'Antonov An-26'),
  AN72: T('an72', 'Antonov An-72'),
  AN74: T('an72', 'Antonov An-74'),
  AN124: T('an124', 'Antonov An-124'),
  AN225: T('an225', 'Antonov An-225', 'an225'),

  // ---------------- 其他支线 / 涡桨 ----------------
  B461: T('bae146', 'BAe 146-100'),
  B462: T('bae146', 'BAe 146-200'),
  B463: T('bae146', 'BAe 146-300', 'b463'),
  RJ85: T('rj', 'Avro RJ85'),
  RJ1H: T('rj', 'Avro RJ100'),
  F50: T('f50', 'Fokker 50', 'f50'),
  F70: T('f70', 'Fokker 70', 'f70'),
  F100: T('f100', 'Fokker 100', 'f100'),
  SB20: T('sb20', 'Saab 2000', 'sb20'),
  SF34: T('sf34', 'Saab 340'),
  J328: T('do328', 'Dornier 328JET'),
  PC12: T('pc12', 'Pilatus PC-12'),
  C208: T('c208', 'Cessna 208 Caravan'),
  C212: T('c212', 'CASA C-212'),
  D228: T('do228', 'Dornier 228'),
  L410: T('l410', 'Let L-410'),

  // ---------------- 公务机 ----------------
  C25A: T('bizjet', 'Cessna Citation CJ2'),
  C25B: T('bizjet', 'Cessna Citation CJ3'),
  C25C: T('bizjet', 'Cessna Citation CJ4'),
  C25M: T('bizjet', 'Cessna Citation M2'),
  C500: T('bizjet', 'Cessna Citation I'),
  C510: T('bizjet', 'Cessna Citation Mustang'),
  C525: T('bizjet', 'Cessna CitationJet'),
  C550: T('citation2', 'Cessna Citation II'),
  C560: T('bizjet', 'Cessna Citation V'),
  C56X: T('bizjet', 'Cessna Citation Excel'),
  C680: T('bizjet', 'Cessna Citation Sovereign'),
  C68A: T('bizjet', 'Cessna Citation Latitude'),
  C700: T('bizjet', 'Cessna Citation Longitude'),
  C750: T('bizjet', 'Cessna Citation X'),
  CL30: T('bizjet', 'Bombardier Challenger 300'),
  CL35: T('bizjet', 'Bombardier Challenger 350'),
  CL60: T('bizjet', 'Bombardier Challenger 600'),
  GLF4: T('bizjet', 'Gulfstream IV'),
  GLF5: T('bizjet', 'Gulfstream V'),
  GLF6: T('bizjet', 'Gulfstream G650'),
  GL7T: T('bizjet', 'Bombardier Global 7500'),
  GLEX: T('bizjet', 'Bombardier Global Express'),
  H25B: T('bizjet', 'Hawker 800', 'h25b'),
  LJ35: T('bizjet', 'Learjet 35'),
  LJ45: T('bizjet', 'Learjet 45', 'lj45'),
  LJ60: T('bizjet', 'Learjet 60'),
  F900: T('bizjet', 'Dassault Falcon 900'),
  FA7X: T('bizjet', 'Dassault Falcon 7X'),
  FA8X: T('bizjet', 'Dassault Falcon 8X'),
  HDJT: T('bizjet', 'HondaJet'),
  PC24: T('bizjet', 'Pilatus PC-24'),
  TBM9: T('bizjet', 'Daher TBM 900'),

  // ---------------- 轻型 / 通用航空 ----------------
  C150: T('light', 'Cessna 150', 'c150'),
  C152: T('light', 'Cessna 152'),
  C172: T('c172', 'Cessna 172', 'c172csl'),
  C182: T('light', 'Cessna 182'),
  C206: T('light', 'Cessna 206'),
  C210: T('light', 'Cessna 210'),
  SR22: T('light', 'Cirrus SR22'),
  PA28: T('light', 'Piper PA-28', 'pa28'),
  PA34: T('light', 'Piper PA-34'),
  BE20: T('light', 'Beechcraft King Air 200', 'be20'),
  BE58: T('light', 'Beechcraft Baron 58'),
  BE9L: T('light', 'Beechcraft King Air 90'),
  M20T: T('light', 'Mooney M20'),
  DA42: T('light', 'Diamond DA42'),
  DA62: T('light', 'Diamond DA62'),

  // ---------------- 直升机 ----------------
  B06: T('bell206', 'Bell 206'),
  B206: T('bell206', 'Bell 206'),
  B212: T('heli', 'Bell 212'),
  B214: T('heli', 'Bell 214'),
  B407: T('heli', 'Bell 407'),
  B412: T('heli', 'Bell 412'),
  B429: T('heli', 'Bell 429'),
  B430: T('heli', 'Bell 430'),
  AS50: T('heli', 'Airbus H125'),
  AS55: T('heli', 'Airbus H155'),
  AS65: T('heli', 'Airbus H65'),
  H125: T('heli', 'Airbus H125'),
  H130: T('heli', 'Airbus H130'),
  H135: T('heli', 'Airbus H135'),
  H145: T('heli', 'Airbus H145'),
  H155: T('heli', 'Airbus H155'),
  H175: T('heli', 'Airbus H175'),
  H225: T('heli', 'Airbus H225'),
  EC30: T('heli', 'Airbus EC130'),
  EC35: T('heli', 'Airbus EC135', 'ec135'),
  EC45: T('heli', 'Airbus EC145'),
  EC55: T('heli', 'Airbus EC155'),
  EC65: T('heli', 'Airbus EC165'),
  A109: T('heli', 'Leonardo A109'),
  A119: T('heli', 'Leonardo A119 Koala'),
  A139: T('heli', 'Leonardo AW139'),
  A169: T('heli', 'Leonardo AW169'),
  A189: T('heli', 'Leonardo AW189'),
  AW139: T('heli', 'Leonardo AW139'),
  AW189: T('heli', 'Leonardo AW189'),
  S76: T('heli', 'Sikorsky S-76'),
  S92: T('heli', 'Sikorsky S-92'),
  UH1: T('heli', 'Bell UH-1'),
  R22: T('heli', 'Robinson R22'),
  R44: T('heli', 'Robinson R44'),
  R66: T('heli', 'Robinson R66'),
  MD52: T('heli', 'MD Helicopters MD 520'),

  // ---------------- 滑翔机 ----------------
  ASK21: T('ask21', 'ASK 21'),
  ASK23: T('glider', 'ASK 23'),
  DG80: T('glider', 'DG-800'),
  DG10: T('glider', 'DG-1000'),
  LS8: T('glider', 'LS8'),
  DUOD: T('glider', 'Duo Discus'),
  VENT: T('glider', 'Ventus'),
  DISC: T('glider', 'Discus'),

  // ---------------- 战斗机 / 高性能 ----------------
  F15: T('f15', 'F-15 Eagle'),
  F16: T('fighter', 'F-16 Fighting Falcon'),
  F18: T('fighter', 'F/A-18 Hornet'),
  FA18: T('fighter', 'F/A-18 Hornet'),
  F22: T('fighter', 'F-22 Raptor'),
  F35: T('fighter', 'F-35 Lightning II'),
  SU27: T('fighter', 'Sukhoi Su-27'),
  SU30: T('fighter', 'Sukhoi Su-30'),
  SU35: T('fighter', 'Sukhoi Su-35'),
  MIG29: T('fighter', 'MiG-29'),
  T38: T('fighter', 'Northrop T-38 Talon'),
  B52: T('fighter', 'Boeing B-52'),
  C130: T('fighter', 'Lockheed C-130'),
  C17: T('fighter', 'Boeing C-17'),
  K35R: T('fighter', 'Boeing KC-135'),
  E3TF: T('fighter', 'Boeing E-3 Sentry'),
  P8: T('fighter', 'Boeing P-8 Poseidon'),
  U2: T('fighter', 'Lockheed U-2'),

  // ---------------- 无人机 ----------------
  MQ9: T('mq9', 'MQ-9 Reaper'),
  MQ1: T('uav', 'MQ-1 Predator'),
  RQ4: T('uav', 'RQ-4 Global Hawk'),
  RQ7: T('uav', 'RQ-7 Shadow'),
  TB2: T('uav', 'Bayraktar TB2'),
  HERON: T('uav', 'IAI Heron'),
  // CSL freighter / classic / regional types (2026-11-25).
  B74F: T('b747', 'Boeing 747-400F', 'b74f'),
  C421: T('light', 'Cessna 421', 'c421'),
  DC10: T('dc10', 'McDonnell Douglas DC-10', 'dc10'),
  F28: T('f28', 'Fokker F28', 'f28'),
  JS41: T('js41', 'BAe Jetstream 41', 'js41'),
  MD11: T('md11', 'McDonnell Douglas MD-11', 'md11'),
  MD83: T('md80', 'McDonnell Douglas MD-83', 'md83'),
  MD90: T('md80', 'McDonnell Douglas MD-90', 'md90'),
  AT42: T('at42', 'ATR 42', 'at42'),
});

/**
 * Resolve which GLB a contact should render.
 * @param {string|null} typeCode ICAO type designator (may be null).
 * @param {string} klass Silhouette class from `classifyAircraft`.
 * @param {Record<string, {url:string}>} classModels CLASS_MODEL_REAL.
 * @returns {{key:string, exact:boolean, family:string|null, typeName:string|null, typeCode:string|null, geometrySource:'dedicated'|'family'|'class'}}
 */
export function typeModelKey(typeCode, klass, classModels) {
  const code = String(typeCode || '')
    .trim()
    .toUpperCase();
  const t = AIRCRAFT_TYPES[code];
  if (t?.model && MODEL_ASSETS[t.model]) {
    return {
      key: t.model,
      exact: t.exact === true,
      family: t.family,
      typeName: t.name,
      typeCode: code,
      geometrySource: t.geometrySource,
    };
  }
  const classAsset = classModels?.[klass];
  if (classAsset) {
    const key = Object.keys(MODEL_ASSETS).find(
      (k) => MODEL_ASSETS[k].url === classAsset.url,
    );
    if (key) {
      return {
        key,
        exact: false,
        family: t?.family || null,
        typeName: t?.name || null,
        typeCode: code || null,
        geometrySource: 'class',
      };
    }
  }
  return {
    key: 'b747',
    exact: false,
    family: t?.family || null,
    typeName: t?.name || null,
    typeCode: code || null,
    geometrySource: 'class',
  };
}

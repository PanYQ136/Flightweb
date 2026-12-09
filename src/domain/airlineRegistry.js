/**
 * Callsign prefix → airline registry.
 *
 * ADS-B carries an ICAO 3-letter callsign prefix (e.g. `CCA981` = Air China),
 * not an airline id. adsbdb resolves most of them, but cargo, charter, bizjet
 * and regionals are routinely missing — this table is the offline fallback so
 * the card and the livery router still know the operator.
 *
 * DATA: curated by hand, not scraped. `icao` is the callsign prefix, `iata` the
 * ticketing code, `tail`/`accent` are the two colours a livery atlas needs
 * (tail fin base + fuselage cheatline/accent). Colours are approximations for
 * identification, not brand-accurate Pantone values.
 *
 * Extend by adding one line; `airlineFromCallsign` needs no change. Prefixes are
 * only trusted when the callsign matches `^[A-Z]{3}\d` (GA registrations and
 * military callsigns must not be painted as an airline).
 */

const A = (icao, iata, name, short, country, tail, accent) =>
  Object.freeze({ icao, iata, name, short, country, tail, accent });

/** @type {Readonly<Record<string, ReturnType<typeof A>>>} */
export const AIRLINES = Object.freeze({
  // --- 中国大陆 ---
  CCA: A('CCA', 'CA', 'Air China', '国航', 'CN', '#C8102E', '#F5C518'),
  CES: A(
    'CES',
    'MU',
    'China Eastern Airlines',
    '东航',
    'CN',
    '#1B3F94',
    '#E4002B',
  ),
  CSN: A(
    'CSN',
    'CZ',
    'China Southern Airlines',
    '南航',
    'CN',
    '#0B4EA2',
    '#C8102E',
  ),
  CHH: A('CHH', 'HU', 'Hainan Airlines', '海航', 'CN', '#C8102E', '#F5C518'),
  CXA: A('CXA', 'MF', 'Xiamen Air', '厦航', 'CN', '#0B4EA2', '#E4002B'),
  CSZ: A('CSZ', 'ZH', 'Shenzhen Airlines', '深航', 'CN', '#C8102E', '#F5C518'),
  CSC: A('CSC', '3U', 'Sichuan Airlines', '川航', 'CN', '#C8102E', '#1B3F94'),
  CDG: A('CDG', 'SC', 'Shandong Airlines', '山航', 'CN', '#0B4EA2', '#C8102E'),
  CSH: A('CSH', 'FM', 'Shanghai Airlines', '上航', 'CN', '#C8102E', '#1B3F94'),
  CQH: A('CQH', '9C', 'Spring Airlines', '春秋', 'CN', '#00A650', '#F5C518'),
  CDC: A('CDC', 'GJ', 'Loong Air', '长龙', 'CN', '#C8102E', '#F5C518'),
  CBJ: A(
    'CBJ',
    'JD',
    'Beijing Capital Airlines',
    '首航',
    'CN',
    '#C8102E',
    '#F5C518',
  ),
  CQN: A('CQN', 'OQ', 'Chongqing Airlines', '重航', 'CN', '#C8102E', '#1B3F94'),
  CYZ: A(
    'CYZ',
    '8Y',
    'China Postal Airlines',
    '邮航',
    'CN',
    '#0B4EA2',
    '#C8102E',
  ),
  CUA: A(
    'CUA',
    'KN',
    'China United Airlines',
    '联航',
    'CN',
    '#0B4EA2',
    '#C8102E',
  ),
  DKH: A('DKH', 'HO', 'Juneyao Air', '吉祥', 'CN', '#C8102E', '#F5C518'),
  HXA: A(
    'HXA',
    'G5',
    'China Express Airlines',
    '华夏',
    'CN',
    '#00A650',
    '#F5C518',
  ),
  OKA: A('OKA', 'BK', 'Okay Airways', '奥凯', 'CN', '#0B4EA2', '#C8102E'),
  GDC: A('GDC', 'CN', 'Grand China Air', '大新华', 'CN', '#C8102E', '#F5C518'),
  RLH: A('RLH', 'DR', 'Ruili Airlines', '瑞丽', 'CN', '#C8102E', '#F5C518'),
  FZA: A('FZA', 'FU', 'Fuzhou Airlines', '福航', 'CN', '#0B4EA2', '#C8102E'),
  LKE: A('LKE', '8L', 'Lucky Air', '祥鹏', 'CN', '#00A650', '#F5C518'),
  UEA: A('UEA', 'EU', 'Chengdu Airlines', '成航', 'CN', '#C8102E', '#F5C518'),
  GCR: A('GCR', 'GS', 'Tianjin Airlines', '天航', 'CN', '#C8102E', '#1B3F94'),
  JYH: A('JYH', 'AQ', '9 Air', '九元', 'CN', '#F5C518', '#1B3F94'),

  // --- 中国港澳台 ---
  CPA: A('CPA', 'CX', 'Cathay Pacific', '国泰', 'HK', '#006564', '#B5A36A'),
  HDA: A('HDA', 'UO', 'HK Express', '香港快运', 'HK', '#7B2D8E', '#F5C518'),
  CRK: A(
    'CRK',
    'HX',
    'Hong Kong Airlines',
    '香港航空',
    'HK',
    '#C8102E',
    '#F5C518',
  ),
  AMU: A('AMU', 'NX', 'Air Macau', '澳航', 'MO', '#C8102E', '#F5C518'),
  EVA: A('EVA', 'BR', 'EVA Air', '长荣', 'TW', '#00693E', '#F5C518'),
  CAL: A('CAL', 'CI', 'China Airlines', '华航', 'TW', '#C8102E', '#1B3F94'),
  SJX: A('SJX', 'JX', 'STARLUX Airlines', '星宇', 'TW', '#1B3F94', '#B5A36A'),

  // --- 亚太 ---
  ANA: A(
    'ANA',
    'NH',
    'All Nippon Airways',
    '全日空',
    'JP',
    '#0B4EA2',
    '#00A0E9',
  ),
  JAL: A('JAL', 'JL', 'Japan Airlines', '日航', 'JP', '#C8102E', '#111111'),
  KAL: A('KAL', 'KE', 'Korean Air', '大韩', 'KR', '#0B4EA2', '#C8102E'),
  AAR: A('AAR', 'OZ', 'Asiana Airlines', '韩亚', 'KR', '#C8102E', '#F5C518'),
  SIA: A('SIA', 'SQ', 'Singapore Airlines', '新航', 'SG', '#1B3F94', '#F5C518'),
  SLK: A('SLK', 'TR', 'Scoot', '酷航', 'SG', '#F5C518', '#111111'),
  MAS: A('MAS', 'MH', 'Malaysia Airlines', '马航', 'MY', '#0B4EA2', '#C8102E'),
  AXM: A('AXM', 'AK', 'AirAsia', '亚航', 'MY', '#C8102E', '#F5C518'),
  THA: A('THA', 'TG', 'Thai Airways', '泰航', 'TH', '#5B2D8E', '#F5C518'),
  GIA: A('GIA', 'GA', 'Garuda Indonesia', '鹰航', 'ID', '#0B4EA2', '#00A0E9'),
  LNI: A('LNI', 'JT', 'Lion Air', '狮航', 'ID', '#C8102E', '#F5C518'),
  PAL: A(
    'PAL',
    'PR',
    'Philippine Airlines',
    '菲航',
    'PH',
    '#0B4EA2',
    '#C8102E',
  ),
  CEB: A('CEB', '5J', 'Cebu Pacific', '宿务', 'PH', '#F5C518', '#1B3F94'),
  HVN: A('HVN', 'VN', 'Vietnam Airlines', '越航', 'VN', '#00693E', '#F5C518'),
  VJC: A('VJC', 'VJ', 'VietJet Air', '越捷', 'VN', '#C8102E', '#F5C518'),
  AIQ: A('AIQ', 'FD', 'Thai AirAsia', '泰亚航', 'TH', '#C8102E', '#F5C518'),

  // --- 中东 / 南亚 ---
  UAE: A('UAE', 'EK', 'Emirates', '阿联酋', 'AE', '#C8102E', '#B5A36A'),
  ETD: A('ETD', 'EY', 'Etihad Airways', '阿提哈德', 'AE', '#B5A36A', '#111111'),
  QTR: A('QTR', 'QR', 'Qatar Airways', '卡塔尔', 'QA', '#5B2D8E', '#B5A36A'),
  SVA: A('SVA', 'SV', 'Saudia', '沙航', 'SA', '#00693E', '#B5A36A'),
  KAC: A('KAC', 'KU', 'Kuwait Airways', '科威特', 'KW', '#0B4EA2', '#B5A36A'),
  ELY: A('ELY', 'LY', 'El Al', '以航', 'IL', '#0B4EA2', '#B5A36A'),
  AIC: A('AIC', 'AI', 'Air India', '印航', 'IN', '#C8102E', '#B5A36A'),
  IGO: A('IGO', '6E', 'IndiGo', '靛蓝', 'IN', '#1B3F94', '#00A0E9'),
  SEJ: A('SEJ', 'SG', 'SpiceJet', '香料', 'IN', '#C8102E', '#F5C518'),
  VTI: A('VTI', 'UK', 'Vistara', '维斯塔拉', 'IN', '#5B2D8E', '#B5A36A'),
  PIA: A(
    'PIA',
    'PK',
    'Pakistan International',
    '巴航',
    'PK',
    '#00693E',
    '#B5A36A',
  ),
  // P3-15：SQC 与 SIA 共用 IATA 'SQ' 是事实（货运分部共用票务码），不是录入
  // 错误；logo/涂装管线一律按 ICAO 键控，SQC 应使用货运标识而非母公司标。
  SQC: A(
    'SQC',
    'SQ',
    'Singapore Airlines Cargo',
    '新航货运',
    'SG',
    '#1B3F94',
    '#F5C518',
  ),

  // --- 欧洲 ---
  BAW: A('BAW', 'BA', 'British Airways', '英航', 'GB', '#0B4EA2', '#C8102E'),
  EZY: A('EZY', 'U2', 'easyJet', '易捷', 'GB', '#FF6600', '#111111'),
  VIR: A('VIR', 'VS', 'Virgin Atlantic', '维珍', 'GB', '#C8102E', '#B5A36A'),
  DLH: A('DLH', 'LH', 'Lufthansa', '汉莎', 'DE', '#0B4EA2', '#F5C518'),
  EWG: A('EWG', 'EW', 'Eurowings', '欧洲之翼', 'DE', '#5B2D8E', '#F5C518'),
  AFR: A('AFR', 'AF', 'Air France', '法航', 'FR', '#1B3F94', '#C8102E'),
  TVF: A('TVF', 'TO', 'Transavia France', '泛航', 'FR', '#00A650', '#FFFFFF'),
  KLM: A('KLM', 'KL', 'KLM', '荷航', 'NL', '#00A0E9', '#0B4EA2'),
  TRA: A('TRA', 'HV', 'Transavia', '泛航', 'NL', '#00A650', '#FFFFFF'),
  IBE: A('IBE', 'IB', 'Iberia', '伊比利亚', 'ES', '#C8102E', '#F5C518'),
  VLG: A('VLG', 'VY', 'Vueling', '伏林', 'ES', '#F5C518', '#111111'),
  ANE: A('ANE', 'YW', 'Air Nostrum', '诺斯特姆', 'ES', '#C8102E', '#F5C518'),
  AZA: A('AZA', 'AZ', 'ITA Airways', 'ITA', 'IT', '#0B4EA2', '#00A650'),
  SWR: A('SWR', 'LX', 'Swiss', '瑞航', 'CH', '#C8102E', '#FFFFFF'),
  AUA: A('AUA', 'OS', 'Austrian Airlines', '奥航', 'AT', '#C8102E', '#FFFFFF'),
  SAS: A('SAS', 'SK', 'SAS', '北欧', 'SE', '#0B4EA2', '#B5A36A'),
  FIN: A('FIN', 'AY', 'Finnair', '芬航', 'FI', '#0B4EA2', '#FFFFFF'),
  NAX: A('NAX', 'DY', 'Norwegian', '挪威', 'NO', '#C8102E', '#FFFFFF'),
  RYR: A('RYR', 'FR', 'Ryanair', '瑞安', 'IE', '#0B4EA2', '#F5C518'),
  EIN: A('EIN', 'EI', 'Aer Lingus', '爱航', 'IE', '#00693E', '#B5A36A'),
  TAP: A('TAP', 'TP', 'TAP Air Portugal', '葡航', 'PT', '#00693E', '#C8102E'),
  AEE: A('AEE', 'A3', 'Aegean Airlines', '爱琴海', 'GR', '#0B4EA2', '#C8102E'),
  THY: A('THY', 'TK', 'Turkish Airlines', '土航', 'TR', '#C8102E', '#B5A36A'),
  LOT: A(
    'LOT',
    'LO',
    'LOT Polish Airlines',
    '波航',
    'PL',
    '#0B4EA2',
    '#C8102E',
  ),
  CSA: A('CSA', 'OK', 'Czech Airlines', '捷航', 'CZ', '#C8102E', '#0B4EA2'),
  WZZ: A('WZZ', 'W6', 'Wizz Air', '维兹', 'HU', '#5B2D8E', '#C8102E'),
  AFL: A('AFL', 'SU', 'Aeroflot', '俄航', 'RU', '#0B4EA2', '#C8102E'),
  SBI: A('SBI', 'S7', 'S7 Airlines', 'S7', 'RU', '#00A650', '#FFFFFF'),
  UTA: A('UTA', 'UT', 'UTair', 'UT', 'RU', '#0B4EA2', '#F5C518'),

  // --- 美洲 ---
  UAL: A('UAL', 'UA', 'United Airlines', '美联航', 'US', '#0B4EA2', '#B5A36A'),
  DAL: A('DAL', 'DL', 'Delta Air Lines', '达美', 'US', '#C8102E', '#0B4EA2'),
  AAL: A('AAL', 'AA', 'American Airlines', '美航', 'US', '#1B3F94', '#C8102E'),
  SWA: A('SWA', 'WN', 'Southwest Airlines', '西南', 'US', '#F5C518', '#1B3F94'),
  JBU: A('JBU', 'B6', 'JetBlue', '捷蓝', 'US', '#1B3F94', '#00A650'),
  ASA: A(
    'ASA',
    'AS',
    'Alaska Airlines',
    '阿拉斯加',
    'US',
    '#00693E',
    '#0B4EA2',
  ),
  HAL: A(
    'HAL',
    'HA',
    'Hawaiian Airlines',
    '夏威夷',
    'US',
    '#5B2D8E',
    '#C8102E',
  ),
  QXE: A('QXE', 'QX', 'Horizon Air', '地平线', 'US', '#00693E', '#0B4EA2'),
  FFT: A('FFT', 'F9', 'Frontier Airlines', '边疆', 'US', '#00693E', '#FFFFFF'),
  NKS: A('NKS', 'NK', 'Spirit Airlines', '精神', 'US', '#F5C518', '#111111'),
  ACA: A('ACA', 'AC', 'Air Canada', '加航', 'CA', '#C8102E', '#FFFFFF'),
  WJA: A('WJA', 'WS', 'WestJet', '西捷', 'CA', '#00693E', '#00A0E9'),
  AMX: A('AMX', 'AM', 'Aeromexico', '墨航', 'MX', '#0B4EA2', '#C8102E'),
  VOI: A('VOI', 'Y4', 'Volaris', '沃拉里斯', 'MX', '#5B2D8E', '#F5C518'),
  LAN: A('LAN', 'LA', 'LATAM Airlines', '拉塔姆', 'CL', '#1B3F94', '#C8102E'),
  GLO: A('GLO', 'G3', 'GOL', '高尔', 'BR', '#FF6600', '#111111'),
  AZU: A('AZU', 'AD', 'Azul', '阿苏尔', 'BR', '#0B4EA2', '#00A650'),
  ARG: A(
    'ARG',
    'AR',
    'Aerolineas Argentinas',
    '阿根廷',
    'AR',
    '#00A0E9',
    '#FFFFFF',
  ),
  AVA: A('AVA', 'AV', 'Avianca', '阿维安卡', 'CO', '#C8102E', '#B5A36A'),

  // --- 非洲 / 大洋洲 ---
  ETH: A('ETH', 'ET', 'Ethiopian Airlines', '埃塞', 'ET', '#00693E', '#F5C518'),
  KQA: A('KQA', 'KQ', 'Kenya Airways', '肯航', 'KE', '#00693E', '#C8102E'),
  SAA: A(
    'SAA',
    'SA',
    'South African Airways',
    '南非',
    'ZA',
    '#0B4EA2',
    '#F5C518',
  ),
  MSR: A('MSR', 'MS', 'EgyptAir', '埃航', 'EG', '#0B4EA2', '#F5C518'),
  RAM: A('RAM', 'AT', 'Royal Air Maroc', '摩洛哥', 'MA', '#C8102E', '#00693E'),
  QFA: A('QFA', 'QF', 'Qantas', '澳航', 'AU', '#C8102E', '#FFFFFF'),
  JST: A('JST', 'JQ', 'Jetstar', '捷星', 'AU', '#FF6600', '#111111'),
  VOZ: A('VOZ', 'VA', 'Virgin Australia', '维珍澳', 'AU', '#C8102E', '#FFFFFF'),
  ANZ: A('ANZ', 'NZ', 'Air New Zealand', '新西兰', 'NZ', '#111111', '#FFFFFF'),

  // --- 货运 / 特殊 ---
  FDX: A('FDX', 'FX', 'FedEx Express', '联邦快递', 'US', '#5B2D8E', '#FF6600'),
  UPS: A('UPS', '5X', 'UPS Airlines', 'UPS', 'US', '#5B2D8E', '#B5A36A'),
  GTI: A('GTI', '5Y', 'Atlas Air', '阿特拉斯', 'US', '#0B4EA2', '#FFFFFF'),
  CKS: A('CKS', 'K4', 'Kalitta Air', '卡利塔', 'US', '#0B4EA2', '#C8102E'),
  CLX: A('CLX', 'CV', 'Cargolux', '卢森堡货航', 'LU', '#C8102E', '#0B4EA2'),
  BOX: A('BOX', '3S', 'AeroLogic', '空逻', 'DE', '#F5C518', '#111111'),
  NCA: A(
    'NCA',
    'KZ',
    'Nippon Cargo Airlines',
    '日货',
    'JP',
    '#0B4EA2',
    '#FFFFFF',
  ),
  BOE: A('BOE', 'BO', 'Boeing', '波音试飞', 'US', '#0B4EA2', '#FFFFFF'),
  // P3-15：AIB（空客试飞）与 AIC 共用 IATA 'AI' 同为事实；标识按 ICAO 区分。
  AIB: A('AIB', 'AI', 'Airbus', '空客试飞', 'FR', '#1B3F94', '#FFFFFF'),
});

const normalizeCallsign = (callsign) =>
  String(callsign || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

// IATA fallback for feeds that broadcast a 2-letter ticketing prefix instead of
// the ICAO callsign. AIB (Airbus test) and SQC (SIA Cargo) share their parent's
// IATA code but must not hijack the passenger lookup: AI belongs to AIC (Air
// India), SQ to SIA (Singapore Airlines).
const IATA_INDEX = (() => {
  const out = {};
  for (const [icao, airline] of Object.entries(AIRLINES)) {
    if (icao === 'AIB' || icao === 'SQC') continue;
    if (airline.iata && !out[airline.iata]) out[airline.iata] = airline;
  }
  return Object.freeze(out);
})();

/**
 * Full display identity for an airline-style callsign.
 *
 * Accepts the normal ICAO form (`CCA981`) first. Some upstream feeds emit the
 * 2-letter IATA form (`CA1234`); those resolve through IATA_INDEX. Unknown
 * prefixes return null — callers must not guess another airline.
 */
export function airlineFromCallsign(callsign) {
  const cs = normalizeCallsign(callsign);
  const icao = /^([A-Z]{3})(\d[A-Z0-9]*)$/.exec(cs);
  if (icao) return AIRLINES[icao[1]] || null;
  const iata = /^([A-Z0-9]{2})(\d[A-Z0-9]*)$/.exec(cs);
  if (!iata) return null;
  return IATA_INDEX[iata[1]] || null;
}

/**
 * Livery key for an airline-style callsign.
 *
 * Returns the 3-letter ICAO prefix even when it is absent from AIRLINES, so an
 * asset that exists in LIVERY_MANIFEST is still reachable without requiring a
 * hand-curated registry row. For a 2-letter IATA callsign it only returns an
 * ICAO code when the ticketing prefix is known; otherwise null (base paint).
 */
export function airlineLiveryCode(callsign) {
  const cs = normalizeCallsign(callsign);
  const icao = /^([A-Z]{3})(\d[A-Z0-9]*)$/.exec(cs);
  if (icao) return icao[1];
  const iata = /^([A-Z0-9]{2})(\d[A-Z0-9]*)$/.exec(cs);
  if (!iata) return null;
  return IATA_INDEX[iata[1]]?.icao || null;
}

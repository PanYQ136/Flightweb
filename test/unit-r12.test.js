/**
 * R12：additive 开源数据接入的纯函数单测。
 * 覆盖：OurAirports 访问器（含数据缺失降级）、flightDetailModel 的 open 字段、
 * NOAA METAR 投影/校验/缓存/降级、RainViewer 瓦片 URL 与失败降级。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findOpenAirport,
  airportOpenInfo,
  loadAirports,
  airportsLoaded,
} from '../src/data/generated/airportsOpenAccessor.js';
import { flightDetailModel } from '../src/data/flightDetailModel.js';
import {
  validIcao,
  projectMetar,
  createMetar,
} from '../server/providers/weather/metar.js';
import { radarTileUrl, latestRadarPath } from '../src/ui/weatherLayer.js';
import {
  validLatLon,
  weatherCodeLabel,
  projectOpenMeteo,
  createOpenMeteo,
} from '../server/providers/weather/openMeteo.js';
import {
  validQWeatherHost,
  projectQWeather,
  projectSeniverse,
  projectWeatherCN,
  createQWeather,
  createWeatherCN,
  createSeniverse,
  createCurrentWeather,
} from '../server/providers/weather/currentWeather.js';

const base = {
  icao24: '780ab1',
  callsign: 'CCA123',
  typeCode: 'B789',
  route: {
    origin: { code: 'PEK', iata: 'PEK', icao: 'ZBAA', name: 'Beijing' },
    destination: { code: 'SHA', iata: 'SHA', icao: 'ZSSS' },
  },
};

test('R12 机场库：IATA/ICAO 双入口，中文名表不被替换', async () => {
  const { airportNameZh } = await import('../src/domain/airportNamesZh.js');
  assert.equal(airportNameZh('PEK'), '北京首都');
  // 机场库是懒加载的（约 5 MB JSON，不进首屏关键路径）：载入完成前同步
  // 查询一律返回 null，不抛异常。
  assert.equal(airportsLoaded(), false);
  assert.equal(findOpenAirport('PEK'), null);
  await loadAirports();
  assert.equal(airportsLoaded(), true);
  const a = findOpenAirport('PEK');
  assert.ok(a, 'OurAirports 库应含 PEK');
  assert.equal(a.iata, 'PEK');
  assert.equal(findOpenAirport('ZBAA')?.icao, 'ZBAA');
  assert.equal(findOpenAirport('ZZZZ'), null);
  assert.equal(findOpenAirport(''), null);
  const info = airportOpenInfo('PEK');
  assert.ok(info?.nameEn);
  assert.ok(Number.isFinite(info.lat) && Number.isFinite(info.lon));
  assert.equal(airportOpenInfo('ZZZZ'), null);
  // R13：频率为 additive 数组；EHAM 有真实 VHF，PEK 无数据必须空数组（不编造）。
  const eham = airportOpenInfo('EHAM');
  assert.ok(Array.isArray(eham?.frequencies));
  assert.ok(eham.frequencies.length > 0, 'EHAM 应有 OurAirports 频率');
  assert.ok(
    eham.frequencies.every(
      (f) => Number.isFinite(f.mhz) && f.mhz > 0 && f.mhz <= 999,
    ),
  );
  assert.deepEqual(info.frequencies, [], 'PEK 无频率数据时空数组');
});

test('R12 flightDetailModel additive open 字段，不破坏既有字段', async () => {
  await loadAirports();
  const m = flightDetailModel(base);
  assert.equal(m.originDetail.nameZh, '北京首都');
  assert.ok(m.originDetail.open?.nameEn, 'PEK 英文名应补齐');
  assert.ok(m.originDetail.open.runways >= 0);
  const empty = flightDetailModel({ icao24: 'abc123' });
  assert.equal(empty.originDetail.open, null);
});

test('R12 METAR：严格 ICAO、真实字段投影、缓存与降级', async () => {
  assert.equal(validIcao('ZBAA'), true);
  assert.equal(validIcao('ZBAA/../etc'), false);
  assert.equal(validIcao(''), false);
  assert.deepEqual(projectMetar(null), null);
  const sample = {
    icaoId: 'ZBAA',
    rawOb: 'METAR ZBAA 210800Z 18008KT 6000 FEW030 12/M03 Q1013',
    fltCat: 'VFR',
    temp: 12,
    dewp: -3,
    wdir: 180,
    wspd: 8,
    visib: '4',
    clouds: [{ cover: 'FEW', base: 3000 }],
    reportTime: '2026-11-21T08:00:00Z',
  };
  const p = projectMetar(sample);
  assert.equal(p.category, 'VFR');
  assert.equal(p.tempC, 12);
  assert.equal(p.windDirDeg, 180);
  assert.equal(p.cloudLayers[0].altitudeFt, 3000);
  assert.equal(projectMetar({ fltCat: 'BOGUS' }).category, null);

  let calls = 0;
  const provider = createMetar({
    fetchImpl: async () => {
      calls++;
      return { ok: true, json: async () => [sample] };
    },
  });
  const a = await provider.get('zbaa');
  assert.equal(a.metar.category, 'VFR');
  await provider.get('ZBAA');
  assert.equal(calls, 1, '5 分钟内同机场命中缓存，不再打上游');

  const bad = createMetar({ fetchImpl: async () => ({ ok: false }) });
  const r = await bad.get('EGLL');
  assert.equal(r.metar, null);
  assert.equal(r.unavailable, true, '上游失败降级，不抛异常');
});

test('R12 RainViewer：瓦片 URL 与 manifest 失败降级', async () => {
  assert.equal(
    radarTileUrl('/v2/radar/abc'),
    'https://tilecache.rainviewer.com/v2/radar/abc/256/{z}/{x}/{y}/2/1_1.png',
  );
  const ok = await latestRadarPath(async () => ({
    ok: true,
    json: async () => ({ radar: { past: [{ path: '/v2/radar/x' }] } }),
  }));
  assert.equal(ok, '/v2/radar/x');
  assert.equal(
    await latestRadarPath(async () => {
      throw new Error('offline');
    }),
    null,
  );
});

test('R13 Open-Meteo：坐标校验、真实投影、缓存与降级', async () => {
  assert.equal(validLatLon(40.08, 116.59), true);
  assert.equal(validLatLon('40.08', '116.59'), true);
  assert.equal(validLatLon(91, 0), false);
  assert.equal(validLatLon(0, 181), false);
  assert.equal(validLatLon(NaN, 0), false);
  assert.equal(weatherCodeLabel(0), 'Clear');
  assert.equal(weatherCodeLabel(95), 'Thunderstorm');
  assert.equal(weatherCodeLabel(999), null);

  const raw = {
    latitude: 40.1,
    longitude: 116.6,
    current: {
      time: '2026-11-21T09:30',
      temperature_2m: 1.6,
      precipitation: 0,
      weather_code: 0,
      wind_speed_10m: 12.3,
    },
    current_units: {
      temperature_2m: '°C',
      precipitation: 'mm',
      weather_code: 'wmo code',
    },
  };
  const p = projectOpenMeteo(raw, ['temperature_2m']);
  assert.equal(p.condition, 'Clear');
  assert.equal(p.tempC, 1.6);
  assert.equal(p.source, 'Open-Meteo');
  assert.equal(p.windSpeedKmh, 12.3);
  assert.deepEqual(p.fields, ['temperature_2m']);
  assert.equal(projectOpenMeteo(null), null);

  let calls = 0;
  const provider = createOpenMeteo({
    fetchImpl: async () => {
      calls++;
      return { ok: true, json: async () => raw };
    },
  });
  const a = await provider.get('40.08', '116.59');
  assert.equal(a.weather.condition, 'Clear');
  await provider.get(40.09, 116.58); // 同 0.1°格 → 缓存命中
  assert.equal(calls, 1, '0.1° 量化缓存内命中，不再打上游');

  const bad = createOpenMeteo({ fetchImpl: async () => ({ ok: false }) });
  const r = await bad.get(1, 1);
  assert.equal(r.weather, null);
  assert.equal(r.unavailable, true, '上游失败降级，不抛异常');
  const invalid = await bad.get('../../etc', 0);
  assert.equal(invalid.valid, false);
});

test('R13 和风/心知天气投影与国内优先链', async () => {
  assert.equal(validQWeatherHost('mk5u9ym9a8.re.qweatherapi.com'), true);
  assert.equal(
    validQWeatherHost('https://mk5u9ym9a8.re.qweatherapi.com'),
    true,
  );
  assert.equal(validQWeatherHost('evil.example.com'), false);

  const qraw = {
    metadata: {
      attributions: ['https://developer.qweather.com/attribution.html'],
    },
    validTime: '2026-11-28T07:30Z',
    condition: { text: '晴', code: '100' },
    temperature: { value: 14.06, unit: '°C' },
    wind: { direction: { degree: 304 }, speed: { value: 3.54, unit: 'm/s' } },
    precipitation: { amount: { value: 0.4, unit: 'mm' } },
  };
  const qp = projectQWeather(qraw, 31.14, 121.8);
  assert.equal(qp.condition, '晴');
  assert.equal(qp.tempC, 14.06);
  assert.equal(qp.windSpeedKmh, 12.7);
  assert.equal(qp.precipitationMm, 0.4);
  assert.equal(qp.source, '和风天气');
  assert.equal(qp.observedAt, '2026-11-28T07:30Z');

  let qCalls = 0;
  let qUrl = '';
  let qHeader = '';
  const q = createQWeather({
    host: 'abc.re.qweatherapi.com',
    key: 'test-key',
    fetchImpl: async (url, opts) => {
      qCalls++;
      qUrl = url;
      qHeader = opts.headers['x-qw-api-key'];
      return { ok: true, json: async () => qraw };
    },
  });
  const qa = await q.get(31.14, 121.8);
  assert.equal(qa.weather.source, '和风天气');
  assert.match(
    qUrl,
    /^https:\/\/abc\.re\.qweatherapi\.com\/weather\/v1\/current\/31\.1400\/121\.8000$/,
  );
  assert.equal(qHeader, 'test-key');
  await q.get(31.15, 121.81);
  assert.equal(qCalls, 1, '0.1° 量化缓存命中');

  const sraw = {
    results: [
      {
        location: { name: '浦东' },
        now: { text: '多云', temperature: '16' },
        last_update: '2026-11-28T15:24:11+08:00',
      },
    ],
  };
  const sp = projectSeniverse(sraw, 31.14, 121.8);
  assert.equal(sp.condition, '多云');
  assert.equal(sp.tempC, 16);
  assert.equal(sp.source, '心知天气');
  let sUrl = '';
  const s = createSeniverse({
    key: 'test-key',
    fetchImpl: async (url) => {
      sUrl = url;
      return { ok: true, json: async () => sraw };
    },
  });
  const sa = await s.get(31.14, 121.8);
  assert.equal(sa.weather.source, '心知天气');
  assert.match(sUrl, /location=31\.1400%3A121\.8000/);

  let calls = [0, 0];
  const chain = createCurrentWeather({
    providers: [
      {
        get: async () => {
          calls[0]++;
          return { weather: null, unavailable: true };
        },
      },
      {
        get: async () => {
          calls[1]++;
          return { weather: sp, provider: '心知天气' };
        },
      },
    ],
  });
  const ca = await chain.get(31.14, 121.8);
  assert.equal(ca.weather.source, '心知天气');
  assert.equal(ca.provider, '心知天气');
  assert.equal(calls[0], 1);
  assert.equal(calls[1], 1);
  await chain.get(31.15, 121.81);
  assert.deepEqual(calls, [1, 1], '链路缓存命中，不再尝试上游');

  const dead = createCurrentWeather({
    providers: [{ get: async () => ({ weather: null, unavailable: true }) }],
  });
  const dr = await dead.get(31.14, 121.8);
  assert.equal(dr.weather, null);
  assert.equal(dr.unavailable, true);
  assert.equal((await dead.get('../../etc', 0)).valid, false);
});

test('R13b 华风爱科天气投影、位置键缓存与国内链降级', async () => {
  const raw = {
    LocalObservationDateTime: '2026-12-10T23:40:28+08:00',
    WeatherText: '多云',
    Temperature: { Metric: { Value: 15.0, Unit: 'C' } },
    Precip1hr: { Metric: { Value: 0.0, Unit: 'mm' } },
    Wind: {
      Direction: { Degrees: 45 },
      Speed: { Metric: { Value: 19.4, Unit: 'km/h' } },
    },
    Link: 'https://m.weathercn.com/zh/cn/gulou-district/2332499/current-weather/2332499',
  };
  const p = projectWeatherCN(raw, 26.0745, 119.2965);
  assert.equal(p.condition, '多云');
  assert.equal(p.tempC, 15);
  assert.equal(p.tempUnit, '°C');
  assert.equal(p.windSpeedKmh, 19.4);
  assert.equal(p.windDirectionDeg, 45);
  assert.equal(p.precipitationMm, 0);
  assert.equal(p.source, '华风爱科');
  assert.equal(p.observedAt, raw.LocalObservationDateTime);
  assert.equal(projectWeatherCN([raw], 26, 119)?.condition, '多云');
  assert.equal(projectWeatherCN({}, 26, 119), null);

  const urls = [];
  const provider = createWeatherCN({
    key: 'test-key',
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.includes('/locations/'))
        return { ok: true, json: async () => ({ Key: '2332499' }) };
      return { ok: true, json: async () => raw };
    },
  });
  const a = await provider.get(26.0745, 119.2965);
  assert.equal(a.weather.source, '华风爱科');
  assert.match(urls[0], /geoposition\/search\?q=26\.0745,119\.2965/);
  assert.match(urls[0], /apikey=test-key/);
  assert.match(urls[1], /currentconditions\/v1\/2332499\.json/);
  await provider.get(26.0801, 119.3001);
  assert.equal(urls.length, 2, '0.1°量化缓存命中，不再打上游');

  const chain = createCurrentWeather({
    qweather: { host: '', key: '' },
    weathercn: { key: 'test-key' },
    seniverse: { key: '' },
    openMeteo: { get: async () => ({ weather: null }) },
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.includes('/locations/'))
        return { ok: true, json: async () => ({ Key: '2332499' }) };
      return { ok: true, json: async () => raw };
    },
  });
  const c = await chain.get(26.0745, 119.2965);
  assert.equal(c.weather.source, '华风爱科', 'QWeather 未配置时降级到华风爱科');
  assert.equal(c.provider, '华风爱科');
});

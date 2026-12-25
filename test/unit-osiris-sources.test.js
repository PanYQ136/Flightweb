import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeEonetEvents,
  normalizeGdacsRss,
  normalizeNwsAlerts,
} from '../server/providers/hazards/hazardAlerts.js';
import {
  classifyKp,
  normalizeAlerts,
  normalizeFlares,
  normalizeKp,
} from '../server/providers/hazards/spaceWeather.js';
import { normalizeFirmsCsv } from '../server/providers/hazards/fires.js';
import {
  iodaUrl,
  normalizeIodaEvents,
} from '../server/providers/hazards/ioda.js';
import { readSsnPage, ssnPlace } from '../server/providers/hazards/ssn.js';
import {
  createSentinel,
  normalizeSentinelFeatures,
  parseSentinelQuery,
  COPERNICUS_SEARCH,
  ELEMENT84_SEARCH,
} from '../server/providers/imagery/sentinel.js';
import {
  decodeGrib2,
  frameSource,
  gfsRuns,
  gfsUrl,
  toWindField,
  windTimes,
} from '../server/providers/weather/gfsWind.js';
import {
  createCloudTiles,
  frameTime,
  parseTileQuery,
  tileBbox,
} from '../server/providers/weather/cloudTiles.js';
import {
  createAirplanesLive,
  normalizeAirplanesLive,
  parseAirplanesLiveQuery,
} from '../server/providers/aircraft/airplanesLive.js';

const BASE_MS = Date.parse('2026-12-25T12:00:00.000Z');

function jsonRes(body, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new globalThis.Headers({ 'content-type': 'application/json' }),
    body: new globalThis.ReadableStream({
      start(controller) {
        controller.enqueue(new globalThis.TextEncoder().encode(text));
        controller.close();
      },
    }),
  };
}

test('SSN page parser: filters Mexico quakes to M2.5+ in last 24h', () => {
  const now = BASE_MS;
  const html = `<html><script>
    var epiData1d = [["2026-12-25","10:59:59",16.85,-99.82,12.3,3.2,"25 km al SUROESTE de ACAPULCO, GRO"],
      ["2026-12-25","06:00:00",31.2,-115.3,8.0,2.1,"10 km al NORTE de ENSENADA, BC"],
      ["2026-12-25","05:00:00",15.0,-93.0,35.0,4.1,"70 km al SUROESTE de CD HIDALGO, CHIS"]];
    var epiData2d = [["2026-12-23","01:02:03",18.0,-95.0,20.0,4.5,"OLD QUAKE"],
      ["2026-12-25","01:00:00",17.0,-100.0,10.0,3.0,"10 km al ESTE de TECPAN, GRO"]];
  </script></html>`;
  const quakes = readSsnPage(html, now);
  assert.equal(quakes.length, 3);
  assert.equal(quakes[0].mag, 3.2);
  assert.equal(quakes[0].place, '25 km SW of Acapulco, GRO');
  assert.equal(quakes[1].mag, 4.1);
  assert.equal(quakes[1].depthKm, 35);
  assert.equal(quakes[1].source, 'SSN');
  assert.equal(quakes[1].place, '70 km SW of Cd Hidalgo, CHIS');
  assert.equal(quakes[2].mag, 3);
  assert.ok(quakes.every((q) => q.mag >= 2.5));
  assert.equal(quakes[1].type, 'earthquake');
  assert.ok(Date.parse(quakes[1].time) < Date.parse(quakes[0].time));
  assert.equal(
    ssnPlace('25 km al NORESTE de MEXICO, DF'),
    '25 km NE of Mexico, DF',
  );
  assert.equal(ssnPlace('plain text'), 'plain text');
});

test('hazard alerts: EONET, GDACS RSS and NWS projections normalise', () => {
  const eonet = normalizeEonetEvents({
    events: [
      {
        id: 'EONET_9',
        title: 'Wildfire somewhere',
        categories: [{ id: 'wildfires', title: 'Wildfires' }],
        sources: [{ url: 'https://example.test/event' }],
        geometry: [
          {
            type: 'Point',
            date: '2026-12-24T10:00:00Z',
            coordinates: [120.5, 30.2],
          },
        ],
      },
    ],
  });
  assert.equal(eonet.items.length, 1);
  assert.deepEqual(
    {
      id: eonet.items[0].id,
      lat: eonet.items[0].lat,
      lon: eonet.items[0].lon,
      categoryId: eonet.items[0].categoryId,
      time: eonet.items[0].time,
    },
    {
      id: 'eonet-EONET_9',
      lat: 30.2,
      lon: 120.5,
      categoryId: 'wildfires',
      time: '2026-12-24T10:00:00.000Z',
    },
  );

  const rss = `<rss><channel>
    <item><title>TC ALICE</title><link>https://gdacs.test/1</link>
      <gdacs:eventtype>TC</gdacs:eventtype><gdacs:eventid>1001</gdacs:eventid>
      <gdacs:alertlevel>Orange</gdacs:alertlevel>
      <gdacs:country>Philippines</gdacs:country>
      <gdacs:datemodified>2026-12-25T08:00:00Z</gdacs:datemodified>
      <geo:lat>14.5</geo:lat><geo:long>126.1</geo:long></item>
    <item><title>EQ M6</title>
      <gdacs:eventtype>EQ</gdacs:eventtype><gdacs:eventid>1002</gdacs:eventid>
      <geo:lat>10</geo:lat><geo:long>120</geo:long></item>
  </channel></rss>`;
  const gdacs = normalizeGdacsRss(rss);
  assert.equal(gdacs.items.length, 1);
  assert.equal(gdacs.items[0].id, 'gdacs-TC-1001');
  assert.equal(gdacs.items[0].severity, 'orange');
  assert.equal(gdacs.items[0].lat, 14.5);
  assert.match(gdacs.items[0].title, /Philippines/);

  const nws = normalizeNwsAlerts({
    features: [
      {
        id: 'urn:oid:1',
        properties: {
          headline: 'Flood Warning issued',
          event: 'Flood Warning',
          severity: 'Severe',
          sent: '2026-12-25T09:00:00Z',
          '@id': 'https://api.weather.gov/alerts/1',
        },
        geometry: { type: 'Point', coordinates: [121.4, 31.1] },
      },
      {
        id: 'urn:oid:2',
        properties: { event: 'No geometry' },
        geometry: null,
      },
    ],
  });
  assert.equal(nws.items.length, 1);
  assert.equal(nws.items[0].id, 'nws-urn:oid:1');
  assert.equal(nws.items[0].severity, 'severe');
  assert.equal(nws.items[0].lat, 31.1);
});

test('space weather: Kp class, alerts and flares normalise', () => {
  assert.equal(classifyKp(9).key, 'g5');
  assert.equal(classifyKp(4).key, 'g1');
  assert.equal(classifyKp(2).key, 'quiet');
  const kp = normalizeKp([
    { time_tag: '2026-12-25T09:00:00Z', kp_index: 3 },
    { time_tag: '2026-12-25T09:01:00Z', kp_index: 6.33 },
  ]);
  assert.equal(kp.value, 6.33);
  assert.equal(classifyKp(kp.value).key, 'g3');
  const alerts = normalizeAlerts([
    {
      product_id: 'EF2S',
      issue_datetime: '2026-12-25 08:00:00.000',
      message: ':Product: EF2S\n:Message:\nWarning text',
    },
  ]);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /Warning text/);
  const flares = normalizeFlares([
    {
      max_class: 'M1.2',
      begin_time: '2026-12-25T08:00:00Z',
      max_time: '2026-12-25T08:05:00Z',
    },
  ]);
  assert.equal(flares[0].class, 'M1.2');
});

test('FIRMS CSV: confidence filter and FRP ordering', () => {
  const csv = [
    'latitude,longitude,brightness,scan,track,acq_date,acq_time,satellite,confidence,version,bright_t31,frp,daynight',
    '30.10,120.20,330.1,1,1,2026-12-25,0345,Terra,75,6.1NRT,290.2,12.5,D',
    '30.20,120.30,310.0,1,1,2026-12-25,0345,Terra,15,6.1NRT,290.2,99.0,D',
    '31.00,121.00,360.0,1,1,2026-12-25,0400,Aqua,90,6.1NRT,280.0,50.0,N',
  ].join('\n');
  const feed = normalizeFirmsCsv(csv);
  assert.equal(feed.items.length, 2);
  assert.equal(feed.skipped, 1);
  assert.equal(feed.items[0].frp, 50);
  assert.equal(feed.items[0].lat, 31);
  assert.equal(feed.items[0].time, '2026-12-25T04:00:00.000Z');
});

test('IODA outages: url window and centroid placement', () => {
  const url = iodaUrl(BASE_MS);
  assert.ok(
    url.startsWith(
      'https://api.ioda.inetintel.cc.gatech.edu/v2/outages/events?',
    ),
  );
  assert.ok(url.includes(`until=${Math.floor(BASE_MS / 1000)}`));
  const startSec = Math.floor(BASE_MS / 1000) - 3600;
  const feed = normalizeIodaEvents(
    {
      data: [
        {
          location: 'country/BR',
          location_name: 'Brazil',
          start: startSec,
          duration: 3600,
          datasource: 'bgp',
          score: 1000,
        },
        { location: 'unknown/XX', start: startSec, duration: 60 },
      ],
    },
    BASE_MS,
  );
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].country, 'BR');
  assert.ok(Math.abs(feed.items[0].lat - -10) < 2.1);
  assert.ok(Math.abs(feed.items[0].lon - -51) < 2.1);
  assert.equal(
    feed.items[0].end,
    new Date((startSec + 3600) * 1000).toISOString(),
  );
});

test('Sentinel query validation and STAC payload projection', () => {
  const { key, query } = parseSentinelQuery(
    new URLSearchParams('lat=31.2&lon=121.3&days=14&r=0.25'),
  );
  assert.equal(key, '31.20,121.30,14,0.25');
  assert.deepEqual(query.bbox, [121.05, 30.95, 121.55, 31.45]);
  assert.throws(
    () => parseSentinelQuery(new URLSearchParams('lon=121')),
    /lat/,
  );
  assert.throws(
    () => parseSentinelQuery(new URLSearchParams('lat=99&lon=0')),
    /lat out of range/,
  );
  const clamped = parseSentinelQuery(
    new URLSearchParams('lat=0&lon=0&days=999&r=99'),
  );
  assert.equal(clamped.query.days, 90);
  assert.equal(clamped.query.radius, 3);

  const feed = normalizeSentinelFeatures(
    {
      numberMatched: 5,
      features: [
        {
          id: 'S2B_OLD',
          collection: 'sentinel-2-l2a',
          properties: {
            datetime: '2026-12-01T02:30:00Z',
            platform: 'sentinel-2b',
            'eo:cloud_cover': 12.5,
          },
          bbox: [120, 30, 122, 32],
          assets: { thumbnail: { href: 'https://example.test/t.jpg' } },
        },
        {
          id: 'S2A_NEW',
          properties: {
            datetime: '2026-12-24T02:30:00Z',
            platform: 'sentinel-2a',
            'eo:cloud_cover': 3,
          },
          bbox: [120, 30, 122, 32],
          links: [{ rel: 'thumbnail', href: 'https://example.test/t2.jpg' }],
        },
      ],
    },
    'sentinel-2-l2a',
  );
  assert.equal(feed.total, 5);
  assert.equal(feed.items[0].id, 'S2A_NEW');
  assert.equal(feed.items[0].thumbnail, 'https://example.test/t2.jpg');
  assert.equal(feed.items[1].cloudCover, 12.5);
});

test('Sentinel provider: falls back to Copernicus when Element84 is empty', async () => {
  const calls = [];
  const sentinel = createSentinel({
    now: () => BASE_MS,
    fetchImpl: async (url, init) => {
      calls.push(url);
      if (url === ELEMENT84_SEARCH) {
        const body = JSON.parse(init.body);
        if (body.collections[0] === 'sentinel-2-l2a') {
          return jsonRes({ features: [], numberMatched: 7 });
        }
        return jsonRes({ features: [] });
      }
      if (url === COPERNICUS_SEARCH) {
        return jsonRes({
          features: [
            {
              id: 'COP_1',
              properties: {
                datetime: '2026-12-23T05:00:00Z',
                platform: 'sentinel-1a',
              },
              bbox: [120, 30, 122, 32],
            },
          ],
        });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const result = await sentinel.get('31.20,121.30,30,0.5');
  assert.equal(result.ok, true);
  assert.equal(result.upstream, 'copernicus');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'COP_1');
  assert.ok(calls.includes(ELEMENT84_SEARCH));
  assert.ok(calls.includes(COPERNICUS_SEARCH));
  const upstreams = result.attempts.map((a) => a.upstream);
  assert.ok(upstreams.includes('element84'));
  assert.ok(upstreams.includes('copernicus'));
});

test('GFS wind: run cadence, slider times and frame mapping are pure', () => {
  const runs = gfsRuns(BASE_MS);
  assert.equal(runs.length, 3);
  assert.equal(new Date(runs[0]).toISOString(), '2026-12-25T06:00:00.000Z');
  assert.equal(new Date(runs[1]).toISOString(), '2026-12-25T00:00:00.000Z');
  const times = windTimes(runs[0]);
  assert.equal(times.length, (72 + 120) / 3 + 1);
  assert.equal(new Date(times[0]).toISOString(), '2026-12-22T06:00:00.000Z');
  assert.equal(
    new Date(times.at(-1)).toISOString(),
    '2026-12-30T06:00:00.000Z',
  );
  assert.deepEqual(frameSource(Date.parse('2026-12-25T09:00:00Z'), runs[0]), {
    cycle: runs[0],
    fh: 3,
  });
  assert.deepEqual(frameSource(Date.parse('2026-12-24T18:00:00Z'), runs[0]), {
    cycle: Date.parse('2026-12-24T18:00:00Z'),
    fh: 0,
  });
  const url = gfsUrl(runs[0], 3);
  assert.ok(url.includes('gfs.20261225%2F06%2Fatmos'));
  assert.ok(url.includes('gfs.t06z.pgrb2.1p00.f003'));
  assert.ok(url.includes('var_UGRD=on&var_VGRD=on&lev_10_m_above_ground=on'));
  assert.throws(() => decodeGrib2(new Uint8Array(32)), /no message/);
  assert.throws(
    () =>
      toWindField(
        [
          {
            category: 2,
            parameter: 2,
            ni: 2,
            nj: 1,
            la1: 0,
            lo1: 0,
            di: 1,
            dj: 1,
            values: [1, 2],
          },
        ],
        '2026-12-25T06:00:00.000Z',
      ),
    /UGRD\/VGRD/,
  );
});

test('GMGSI cloud tiles: query validation, bbox and frame time', () => {
  // 20-minute publish delay: at 12:10Z only the 11:00Z frame is published.
  assert.equal(
    frameTime(Date.parse('2026-12-25T12:09:00Z')),
    '2026-12-25T11:00:00Z',
  );
  assert.equal(
    frameTime(Date.parse('2026-12-25T12:20:00Z')),
    '2026-12-25T12:00:00Z',
  );
  const bbox = tileBbox(1, 1, 0);
  assert.equal(bbox[0], 0);
  assert.equal(bbox[2], 20037508.342789244);
  assert.equal(bbox[1], 0);
  const ok = parseTileQuery(
    new URLSearchParams('band=vis&z=2&x=3&y=1'),
    Date.parse('2026-12-25T12:10:00Z'),
  );
  assert.ok(!ok.error);
  assert.equal(ok.time, '2026-12-25T11:00:00Z');
  assert.ok(ok.url.includes('LAYERS=global_visible_imagery_mosaic'));
  assert.ok(ok.url.includes('TIME=2026-12-25T11%3A00%3A00Z'));
  assert.equal(
    parseTileQuery(new URLSearchParams('z=7&x=0&y=0'), BASE_MS).error,
    'invalid z',
  );
  assert.equal(
    parseTileQuery(new URLSearchParams('z=1&x=2&y=0'), BASE_MS).error,
    'invalid x/y',
  );
  assert.equal(
    parseTileQuery(new URLSearchParams('band=uv&z=1&x=0&y=0'), BASE_MS).error,
    'invalid band',
  );
  assert.equal(
    parseTileQuery(
      new URLSearchParams('z=1&x=0&y=0&time=2026-12-25T13:00:00Z'),
      Date.parse('2026-12-25T12:10:00Z'),
    ).error,
    'time out of range',
  );
});

test('cloud tiles provider caches PNG bytes and serves stale on failure', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  let fail = false;
  let calls = 0;
  let nowMs = BASE_MS;
  const tiles = createCloudTiles({
    now: () => nowMs,
    fetchImpl: async () => {
      calls += 1;
      if (fail) throw new Error('boom');
      return {
        ok: true,
        status: 200,
        headers: new globalThis.Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () =>
          png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
      };
    },
  });
  const query = parseTileQuery(
    new URLSearchParams('band=ir&z=1&x=1&y=1'),
    nowMs,
  );
  const first = await tiles.loadTile(query);
  assert.equal(first.stale, false);
  assert.equal(first.type, 'image/png');
  assert.equal(calls, 1);
  const second = await tiles.loadTile(query);
  assert.equal(second.stale, false);
  assert.equal(calls, 1);
  fail = true;
  nowMs += 20 * 60_000; // past TTL
  const third = await tiles.loadTile(query);
  assert.equal(third.stale, true);
  assert.equal(third.type, 'image/png');
});

test('airplanes.live: missing key short-circuits, present key normalises feed', async () => {
  let calls = 0;
  const noKey = createAirplanesLive({
    now: () => BASE_MS,
    env: () => ({}),
    fetchImpl: async () => {
      calls += 1;
      throw new Error('should not be called');
    },
  });
  const missing = await noKey.get('31.20,121.30,100');
  assert.equal(missing.ok, false);
  assert.equal(missing.configured, false);
  assert.equal(missing.error, 'missing_api_key');
  assert.equal(calls, 0);

  const withKey = createAirplanesLive({
    now: () => BASE_MS,
    env: () => ({ AIRPLANES_LIVE_API_KEY: 'secret-key' }),
    fetchImpl: async (url, init) => {
      calls += 1;
      assert.ok(url.endsWith('/v2/point/31.20/121.30/100'));
      assert.equal(init.headers['x-api-key'], 'secret-key');
      return jsonRes({
        total: 1,
        ac: [
          {
            hex: '780a1b',
            flight: ' MU5101 ',
            lat: 31.2,
            lon: 121.3,
            alt_baro: 32000,
            gs: 450.5,
            track: 90.2,
            baro_rate: 0,
            category: 'A3',
            seen: 1.2,
          },
          { hex: 'bad', lat: null, lon: null },
        ],
      });
    },
  });
  const feed = await withKey.get('31.20,121.30,100');
  assert.equal(feed.ok, true);
  assert.equal(feed.configured, true);
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].hex, '780a1b');
  assert.equal(feed.items[0].callsign, 'MU5101');
  assert.equal(feed.items[0].altBaroFt, 32000);
  assert.equal(feed.totals.upstream, 1);

  const rejected = createAirplanesLive({
    env: () => ({ AIRPLANES_LIVE_API_KEY: 'wrong' }),
    now: () => BASE_MS,
    fetchImpl: async () => jsonRes({ message: 'bad key' }, 403),
  });
  const denied = await rejected.get('31.20,121.30,100');
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'api_key_rejected');
  assert.equal(denied.status, 403);
});

test('airplanes.live query clamping and payload projection helpers', () => {
  const q = parseAirplanesLiveQuery(
    new URLSearchParams('lat=31.234&lon=121.31&r=999'),
  );
  assert.equal(q.key, '31.23,121.31,250');
  assert.equal(q.r, 250);
  assert.throws(
    () => parseAirplanesLiveQuery(new URLSearchParams('lat=1')),
    /lon/,
  );
  const items = normalizeAirplanesLive({
    ac: [{ hex: 'abc123', lat: 10, lon: 20, alt_baro: 'ground', gs: 5 }],
  });
  assert.equal(items[0].onGround, true);
  assert.equal(items[0].altBaroFt, null);
});

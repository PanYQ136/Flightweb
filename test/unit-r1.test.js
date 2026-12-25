import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fallbackChain,
  feedIdOfSourceName,
  isDegraded,
} from '../src/state/feedChain.js';
import { createFlightSource } from '../src/sources/live/standalone.js';
import { adsbFiAnchor } from '../server/providers/aircraft/adsbfi.js';
import {
  openSkyBboxForView,
  openSkyProxy,
} from '../server/providers/aircraft/opensky.js';

/* R1-1 降级链：固定 OpenSky→adsb.lol→adsb.fi，跳过所选源。 */
test('R1 fallback chain skips the requested feed', () => {
  assert.deepEqual(fallbackChain('opensky'), ['adsblol', 'adsbfi']);
  assert.deepEqual(fallbackChain('adsblol'), ['opensky', 'adsbfi']);
  assert.deepEqual(fallbackChain('adsbfi'), ['opensky', 'adsblol']);
  assert.deepEqual(fallbackChain('nonsense'), ['adsblol', 'adsbfi']);
});

/* R1-2 降级判定：实际源与所选源不一致才标降级；demo 不参与。 */
test('R1 degraded flag compares requested vs actual source', () => {
  assert.equal(isDegraded('adsblol', 'adsb.fi'), true);
  assert.equal(isDegraded('adsblol', 'adsb.lol'), false);
  assert.equal(isDegraded('opensky', 'OpenSky Network'), false);
  assert.equal(isDegraded('opensky', 'adsb.lol'), true);
  assert.equal(isDegraded('demo', 'adsb.fi'), false);
  assert.equal(feedIdOfSourceName('OpenSky Network'), 'opensky');
  assert.equal(feedIdOfSourceName('whatever'), null);
});

/* R1-3 手动选源透传 ?src=，且 snapshot 带 requested/degraded 口径。 */
test('R1 live source forwards ?src= and reports degradation', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    return {
      ok: true,
      status: 200,
      headers: {
        get: (n) =>
          ({
            'x-flight-source': 'adsb.fi',
            'x-feed-source': 'adsb.fi',
          })[String(n).toLowerCase()] ?? null,
      },
      json: async () => ({ states: [], time: 1 }),
    };
  };
  const src = createFlightSource({ fetchImpl, feed: 'adsblol' });
  const snap = await src.getSnapshot({
    latitude: 26,
    longitude: 119,
    height: 500000,
  });
  assert.match(seen[0], /src=adsblol/);
  assert.match(seen[0], /height=500000/);
  assert.equal(snap.requestedSource, 'adsblol');
  assert.equal(snap.degraded, true); // 实际 adsb.fi ≠ 所选 adsblol
  const src2 = createFlightSource({ fetchImpl, feed: 'adsbfi' });
  const snap2 = await src2.getSnapshot({ latitude: 26, longitude: 119 });
  assert.match(seen[1], /src=adsbfi/);
  assert.equal(snap2.degraded, false);
});

/* R1-4 adsb.fi provider 锚点：非法视图拒绝、dist 边界收敛。 */
test('R1 adsb.fi anchor validates the view and clamps dist', () => {
  assert.equal(adsbFiAnchor({ url: '/api/adsbfi/flights' }), null);
  assert.equal(adsbFiAnchor({ url: '/x?lat=91&lon=0' }), null);
  const a = adsbFiAnchor({ url: '/x?lat=26.1&lon=119.2&dist=9999' });
  assert.equal(a.distNm, 250);
  assert.equal(a.lat, 26);
  const b = adsbFiAnchor({ url: '/x?lat=26.1&lon=119.2&dist=100' });
  assert.equal(b.distNm, 100);
});

/* R1-5 区域缓存必须按实际上游隔离：adsb.fi 的响应不能喂给 adsb.lol 选源。 */
test('R1 regional fallback cache is isolated by actual source', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const reply = (payload) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(payload),
  });
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('opendata.adsb.fi')) {
      return reply({ aircraft: [{ hex: 'abc002', lat: 25, lon: 51 }] });
    }
    if (String(url).includes('api.adsb.lol')) {
      return reply({ ac: [{ hex: 'abc001', lat: 25, lon: 51 }] });
    }
    throw new Error(`unexpected upstream ${url}`);
  };
  try {
    let handler;
    openSkyProxy().configureServer({
      middlewares: {
        use(path, fn) {
          if (path === '/api/flights') handler = fn;
        },
      },
    });
    const invoke = (src) =>
      new Promise((resolve, reject) => {
        const headers = {};
        const req = {
          method: 'GET',
          url: `/?src=${src}&lat=12.34&lon=67.89`,
          // R4-01：合成请求补 loopback Host，匹配真实 Node HTTP 请求。
          headers: { host: '127.0.0.1:4325' },
          socket: { remoteAddress: '127.0.0.1' },
        };
        const res = {
          statusCode: 200,
          setHeader(name, value) {
            headers[String(name).toLowerCase()] = String(value);
          },
          writeHead(status, extra = {}) {
            this.statusCode = status;
            for (const [name, value] of Object.entries(extra)) {
              headers[String(name).toLowerCase()] = String(value);
            }
          },
          end(body) {
            resolve({
              status: this.statusCode,
              headers,
              body: JSON.parse(body),
            });
          },
        };
        Promise.resolve(
          handler(req, res, () => reject(new Error('next'))),
        ).catch(reject);
      });

    const fi = await invoke('adsbfi');
    const lol = await invoke('adsblol');
    const fiAgain = await invoke('adsbfi');

    assert.equal(fi.headers['x-flight-source'], 'adsb.fi');
    assert.equal(lol.headers['x-flight-source'], 'adsb.lol');
    assert.equal(fiAgain.headers['x-flight-source'], 'adsb.fi');
    assert.equal(calls.filter((u) => u.includes('opendata.adsb.fi')).length, 1);
    assert.equal(calls.filter((u) => u.includes('api.adsb.lol')).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* R1-6 OpenSky 视口 bbox：官方 bbox 参数、上下界、远景回落全球。 */
test('R1 OpenSky view uses a bounded official bbox', () => {
  const bbox = openSkyBboxForView({
    latitude: 25.35,
    longitude: 51.55,
    height: 500_000,
  });
  assert.ok(bbox);
  const url = new URL(bbox.url);
  assert.equal(url.pathname, '/api/states/all');
  assert.equal(url.searchParams.get('extended'), '1');
  const south = Number(url.searchParams.get('lamin'));
  const west = Number(url.searchParams.get('lomin'));
  const north = Number(url.searchParams.get('lamax'));
  const east = Number(url.searchParams.get('lomax'));
  assert.ok(south < 25.35 && north > 25.35);
  assert.ok(west < 51.55 && east > 51.55);
  assert.ok(north - south <= 30.0001);
  assert.ok(east - west <= 30.0001);
  assert.match(bbox.key, /^bbox:/);
  assert.match(bbox.coverage, /bbox/);

  // Height above the regional threshold keeps existing global semantics.
  assert.equal(
    openSkyBboxForView({
      latitude: 25.35,
      longitude: 51.55,
      height: 2_000_001,
    }),
    null,
  );
});

/*
 * R1-7 视口量化：相机小幅移动与缩放不得改变缓存键。
 *
 * 背景：上游每次调用扣 4 credit（日配额约 4000），而响应缓存按请求的 bbox
 * 分键。客户端以 4 位小数发相机经纬度、以 1 米精度发相机高度，不量化的话
 * 相机每动一下就换一个键 —— 缓存永不命中，自适应 TTL 治理也就无从生效。
 * 量化把「相机挪了一点」变成「同一个视图」。
 */
test('R1 OpenSky view key is stable across small camera moves and zooms', () => {
  const base = openSkyBboxForView({
    latitude: 25.032,
    longitude: 121.5654,
    height: 20_000,
  });
  assert.ok(base);

  // 同一个 0.25° 网格与同一个半跨阶梯内 → 同一个键。
  assert.equal(
    openSkyBboxForView({
      latitude: 25.033,
      longitude: 121.5664,
      height: 20_100,
    }).key,
    base.key,
    '百米级移动不应换键',
  );
  // 缩放只要没跨过半跨阶梯，也不应换键。
  assert.equal(
    openSkyBboxForView({
      latitude: 25.032,
      longitude: 121.5654,
      height: 20_005,
    }).key,
    base.key,
    '同档缩放不应换键',
  );
  // 跨过网格就必须换键（否则会返回另一个区域的机体）。
  assert.notEqual(
    openSkyBboxForView({
      latitude: 25.2,
      longitude: 121.5654,
      height: 20_000,
    }).key,
    base.key,
    '跨 0.25° 网格应换键',
  );

  // 量化后仍然必须守住文档规定的跨度上限（总跨度 ≤30°）。
  for (const height of [0, 500, 5_000, 50_000, 200_000, 800_000, 2_000_000]) {
    const view = openSkyBboxForView({
      latitude: 25.35,
      longitude: 51.55,
      height,
    });
    if (!view) continue;
    const url = new URL(view.url);
    const south = Number(url.searchParams.get('lamin'));
    const north = Number(url.searchParams.get('lamax'));
    const west = Number(url.searchParams.get('lomin'));
    const east = Number(url.searchParams.get('lomax'));
    assert.ok(north - south <= 30.0001, `高度 ${height} 的南北跨度越界`);
    assert.ok(east - west <= 30.0001, `高度 ${height} 的东西跨度越界`);
  }
});

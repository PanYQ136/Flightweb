import test from 'node:test';
import assert from 'node:assert/strict';
import {
  photoApiUrl,
  photoMetaUrl,
  pickPhotoSrc,
  pickPhotoCandidates,
  pickPhotoEntries,
  fetchPhotoSrc,
  fetchPhotoCandidates,
  filterPhotoEntriesByRegistration,
} from '../src/data/planePhoto.js';
import { photoMetaProxy } from '../server/providers/aircraft/photo.js';
import {
  airportDataImageAllowed,
  airportDataPhotoProxy,
  airportDataProxySrc,
} from '../server/providers/aircraft/airportDataImage.js';

test('照片候选顺延：每张先 thumbnail_large 后原图、只收 https、上限 6，首项即 pickPhotoSrc', async () => {
  const payload = {
    photos: [
      {
        thumbnail_large: { src: 'https://t.plnspttrs.net/a_large.jpg' },
        src: 'https://t.plnspttrs.net/a_full.jpg',
      },
      {
        src: 'https://t.plnspttrs.net/b_full.jpg',
        thumbnail_large: { src: '/local.jpg' },
      },
      { thumbnail: { src: 'https://t.plnspttrs.net/c_t.jpg' } },
    ],
  };
  assert.deepEqual(pickPhotoCandidates(payload), [
    'https://t.plnspttrs.net/a_large.jpg',
    'https://t.plnspttrs.net/a_full.jpg',
    'https://t.plnspttrs.net/b_full.jpg',
  ]);
  assert.equal(pickPhotoCandidates(payload)[0], pickPhotoSrc(payload));
  assert.deepEqual(pickPhotoCandidates({ photos: [] }), []);
  const many = {
    photos: Array.from({ length: 10 }, (_, i) => ({
      src: `https://t.plnspttrs.net/${i}.jpg`,
    })),
  };
  assert.equal(pickPhotoCandidates(many).length, 6);

  const list = await fetchPhotoCandidates('4CAE4A', {
    fetchImpl: async () => ({ ok: true, json: async () => payload }),
  });
  assert.deepEqual(list, pickPhotoCandidates(payload));
  assert.deepEqual(
    await fetchPhotoCandidates('4cae4a', {
      fetchImpl: async () => {
        throw new Error('offline');
      },
    }),
    [],
  );
  assert.deepEqual(
    await fetchPhotoCandidates('4cae4a', {
      fetchImpl: async () => ({ ok: false }),
    }),
    [],
  );
});

test('照片按当前注册号过滤：同 hex 的异注册号图宁可隐藏', () => {
  const entries = [
    { link: 'https://www.planespotters.net/photo/1/d-abyf-lufthansa-b748' },
    { link: 'https://www.planespotters.net/photo/2/9m-vae-airasia-a321' },
    { link: 'https://www.planespotters.net/photo/3/9m-rch-airasia-a320' },
  ];
  assert.deepEqual(filterPhotoEntriesByRegistration(entries, '9M-RCH'), [
    entries[2],
  ]);
  assert.deepEqual(filterPhotoEntriesByRegistration(entries, 'D-ABYF'), [
    entries[0],
  ]);
  assert.deepEqual(filterPhotoEntriesByRegistration(entries, '9M-RC'), []);
  assert.deepEqual(filterPhotoEntriesByRegistration(entries, null), []);
  const airportData = {
    link: 'https://airport-data.com/aircraft/photo/001956859',
    source: 'Airport-Data',
    registration: 'B-1289',
  };
  assert.deepEqual(filterPhotoEntriesByRegistration([airportData], 'B-1289'), [
    airportData,
  ]);
  assert.deepEqual(filterPhotoEntriesByRegistration([airportData], 'B-12'), []);
});

test('照片 API URL：hex 小写化 + 端点正确，无本地路径', () => {
  assert.equal(
    photoApiUrl('780AB1'),
    'https://api.planespotters.net/pub/photos/hex/780ab1',
  );
  assert.equal(
    photoApiUrl('4cae4a'),
    'https://api.planespotters.net/pub/photos/hex/4cae4a',
  );
  assert.equal(
    photoApiUrl(null),
    'https://api.planespotters.net/pub/photos/hex/',
  );
});

test('原图挑选：优先 thumbnail_large，其次 src / thumbnail', () => {
  const large = 'https://t.plnspttrs.net/37785/1996309_280.jpg';
  assert.equal(
    pickPhotoSrc({
      photos: [
        {
          thumbnail: { src: 'https://t.plnspttrs.net/x_t.jpg' },
          thumbnail_large: { src: large },
          src: 'https://t.plnspttrs.net/x_full.jpg',
        },
      ],
    }),
    large,
  );
  assert.equal(
    pickPhotoSrc({ photos: [{ src: 'https://t.plnspttrs.net/x_full.jpg' }] }),
    'https://t.plnspttrs.net/x_full.jpg',
  );
  assert.equal(
    pickPhotoSrc({
      photos: [{ thumbnail: { src: 'https://t.plnspttrs.net/x_t.jpg' } }],
    }),
    'https://t.plnspttrs.net/x_t.jpg',
  );
});

test('无照片 / 非 https / 坏响应 → null（卡片走占位）', () => {
  assert.equal(pickPhotoSrc({ photos: [] }), null);
  assert.equal(pickPhotoSrc(null), null);
  assert.equal(
    pickPhotoSrc({ photos: [{ thumbnail_large: { src: '/local.jpg' } }] }),
    null,
  );
});

test('fetchPhotoSrc：经同源元数据端点取原图 URL，失败一律 null，零本地落盘', async () => {
  // 2026-11-24：上游强制"服务端 UA 须带联系方式"，浏览器 UA（含 JSONP）一律 403，
  // 浏览器直连永久失败 → 改走 /api/photo-meta（服务端只转发 JSON，不下载图片）。
  const seen = [];
  const ok = await fetchPhotoSrc('4CAE4A', {
    fetchImpl: async (url, opts) => {
      seen.push({ url, opts });
      return {
        ok: true,
        json: async () => ({
          photos: [
            { thumbnail_large: { src: 'https://t.plnspttrs.net/a_280.jpg' } },
          ],
        }),
      };
    },
  });
  assert.equal(ok, 'https://t.plnspttrs.net/a_280.jpg');
  assert.equal(seen[0].url, '/api/photo-meta?hex=4cae4a');
  assert.equal(seen[0].opts.cache, 'no-store');

  assert.equal(
    await fetchPhotoSrc('7c53d5', {
      fetchImpl: async () => ({ ok: true, json: async () => ({ photos: [] }) }),
    }),
    null,
  );
  assert.equal(
    await fetchPhotoSrc('7c53d5', {
      fetchImpl: async () => ({ ok: false }),
    }),
    null,
  );
  assert.equal(
    await fetchPhotoSrc('7c53d5', {
      fetchImpl: async () => {
        throw new Error('offline');
      },
    }),
    null,
  );
});

test('photoMetaUrl：同源端点 + hex 小写化，注册号按需附加', () => {
  assert.equal(photoMetaUrl('780AB1'), '/api/photo-meta?hex=780ab1');
  assert.equal(
    photoMetaUrl('780AB1', 'B-1289'),
    '/api/photo-meta?hex=780ab1&reg=B-1289',
  );
  assert.equal(photoMetaUrl(null), '/api/photo-meta?hex=');
});

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    // 与 Node 的 ServerResponse 一致：同源门禁（admitSameSiteKeyless）走
    // statusCode/setHeader/end 三件套，不经过 writeHead。
    get statusCode() {
      return this.status;
    },
    set statusCode(value) {
      this.status = value;
    },
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body ?? null;
    },
  };
}

const loopbackReq = (url, headers = {}) => ({
  method: 'GET',
  url,
  headers: { host: '127.0.0.1:4300', ...headers },
  socket: { remoteAddress: '127.0.0.1' },
  resume() {},
});

async function installPhotoMeta(fetchImpl) {
  const plugin = photoMetaProxy({ fetchImpl });
  let handler = null;
  plugin.configureServer({
    middlewares: {
      use(route, fn) {
        assert.equal(route, '/api/photo-meta');
        handler = fn;
      },
    },
  });
  return (req, res) => handler(req, res);
}

test('photoMetaProxy：带合规 UA 转发上游 JSON；同形响应且 no-store', async () => {
  const upstreamBody = JSON.stringify({
    photos: [{ thumbnail_large: { src: 'https://t.plnspttrs.net/x_280.jpg' } }],
  });
  const seen = [];
  const serve = await installPhotoMeta(async (url, opts) => {
    seen.push({ url, opts });
    return {
      ok: true,
      headers: { get: () => null },
      text: async () => upstreamBody,
    };
  });
  const res = fakeRes();
  await serve(loopbackReq('/?hex=780BF7'), res);
  assert.equal(res.status, 200);
  assert.equal(res.body, upstreamBody);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(
    seen[0].url,
    'https://api.planespotters.net/pub/photos/hex/780bf7',
  );
  assert.match(
    seen[0].opts.headers['user-agent'],
    /https:\/\/.*contact|contact:/i,
  );
  assert.equal(
    pickPhotoSrc(JSON.parse(res.body)),
    'https://t.plnspttrs.net/x_280.jpg',
  );

  // 第二次同一架机：内存命中，不再打上游。
  const hit = fakeRes();
  await serve(loopbackReq('/?hex=780bf7'), hit);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers['x-photo-meta-cache'], 'HIT');
  assert.equal(seen.length, 1);
});

test('photoMetaProxy：非法 hex 400；非 GET 405；上游失败 502 且短存', async () => {
  let calls = 0;
  const serve = await installPhotoMeta(async () => {
    calls += 1;
    return { ok: false, status: 403 };
  });
  const bad = fakeRes();
  await serve(loopbackReq('/?hex=zz'), bad);
  assert.equal(bad.status, 400);
  const wrongMethod = fakeRes();
  await serve({ ...loopbackReq('/?hex=780bf7'), method: 'POST' }, wrongMethod);
  assert.equal(wrongMethod.status, 405);
  const failed = fakeRes();
  await serve(loopbackReq('/?hex=780bf7'), failed);
  assert.equal(failed.status, 502);
  assert.equal(calls, 1);
  const again = fakeRes();
  await serve(loopbackReq('/?hex=780bf7'), again);
  assert.equal(again.status, 502);
  assert.equal(again.headers['x-photo-meta-cache'], 'HIT');
  assert.equal(calls, 1, '上游失败后 60 s 内不再重复请求');
});

test('photoMetaProxy：HEAD 同 GET 语义但无响应体；跨站页面 403 且不触达上游', async () => {
  let upstreamCalls = 0;
  const body = JSON.stringify({
    photos: [{ src: 'https://t.plnspttrs.net/x.jpg' }],
  });
  const serve = await installPhotoMeta(async () => {
    upstreamCalls += 1;
    return { ok: true, headers: { get: () => null }, text: async () => body };
  });
  const head = fakeRes();
  await serve({ ...loopbackReq('/?hex=780bf7'), method: 'HEAD' }, head);
  assert.equal(head.status, 200);
  assert.equal(head.body, null, 'HEAD 不带响应体');
  assert.equal(head.headers['content-length'], String(Buffer.byteLength(body)));
  assert.equal(upstreamCalls, 1);

  const cross = fakeRes();
  await serve(
    loopbackReq('/?hex=780bf7', {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    }),
    cross,
  );
  assert.equal(cross.status, 403);
  assert.match(String(cross.body), /Cross-site/, '门禁给出明确原因');
  assert.equal(upstreamCalls, 1, '跨站请求在触达上游前即被拒');
});

test('photoMetaProxy：Planespotters 无图时用 Airport-Data 兜底并核验注册号', async () => {
  const calls = [];
  const json = (body) => ({
    ok: true,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  });
  const serve = await installPhotoMeta(async (url) => {
    calls.push(url);
    if (url.includes('api.planespotters.net')) {
      return json({ photos: [] });
    }
    if (url.includes('ac_info.json')) {
      return json({ status: 200, reg: 'B-1289', model: 'Boeing 737 MAX 8' });
    }
    if (url.includes('ac_thumb.json')) {
      return json({
        status: 200,
        count: 1,
        data: [
          {
            image: 'https://airport-data.com/images/aircraft/thumbnails/x.jpg',
            link: 'https://airport-data.com/aircraft/photo/001956859',
            photographer: 'Ronald',
          },
        ],
      });
    }
    throw new Error(`unexpected ${url}`);
  });

  const res = fakeRes();
  await serve(loopbackReq('/?hex=750480&reg=B-1289'), res);
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.source, 'Airport-Data');
  assert.equal(payload.registration, 'B-1289');
  assert.equal(payload.photos[0].photographer, 'Ronald');
  assert.equal(payload.photos[0].registration, 'B-1289');
  const expectedProxy = airportDataProxySrc(
    'https://airport-data.com/images/aircraft/thumbnails/x.jpg',
  );
  assert.equal(payload.photos[0].thumbnail_large.src, expectedProxy);
  assert.equal(payload.photos[0].src, expectedProxy);
  assert.equal(
    payload.photos[0].link,
    'https://airport-data.com/aircraft/photo/001956859',
  );
  assert.equal(calls[1], 'https://airport-data.com/api/ac_info.json?m=750480');
  assert.equal(
    calls[2],
    'https://airport-data.com/api/ac_thumb.json?m=750480&r=B-1289&n=3',
  );
  const entries = pickPhotoEntries(payload);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, 'Airport-Data');
  assert.equal(entries[0].registration, 'B-1289');
  assert.deepEqual(
    filterPhotoEntriesByRegistration(entries, 'B-1289'),
    entries,
  );

  const hit = fakeRes();
  await serve(loopbackReq('/?hex=750480&reg=B-1289'), hit);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers['x-photo-meta-cache'], 'HIT');
  assert.equal(calls.length, 3, '同 key 第二次命中缓存，不再打上游');
});

test('photoMetaProxy：Airport-Data 注册号不一致时拒绝照片', async () => {
  const calls = [];
  const json = (body) => ({
    ok: true,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  });
  const serve = await installPhotoMeta(async (url) => {
    calls.push(url);
    if (url.includes('api.planespotters.net')) return json({ photos: [] });
    if (url.includes('ac_info.json')) {
      return json({ status: 200, reg: 'N22QU', model: 'Beech 1079' });
    }
    throw new Error('ac_thumb should not be called after reg mismatch');
  });
  const res = fakeRes();
  await serve(loopbackReq('/?hex=a1e019&reg=B-SHW19'), res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).photos, []);
  assert.equal(calls.length, 2);
  assert.equal(pickPhotoEntries(JSON.parse(res.body)).length, 0);
});

test('Airport-Data 图片代理：域名白名单与展示地址只走同源', () => {
  assert.equal(
    airportDataImageAllowed(
      'https://airport-data.com/images/aircraft/thumbnails/x.jpg',
    ),
    true,
  );
  assert.equal(
    airportDataImageAllowed('https://cdn.airport-data.com/x.jpg'),
    true,
  );
  assert.equal(airportDataImageAllowed('http://airport-data.com/x.jpg'), false);
  assert.equal(airportDataImageAllowed('https://evil.example/x.jpg'), false);
  assert.equal(
    airportDataProxySrc(
      'https://airport-data.com/images/aircraft/thumbnails/x.jpg',
    ),
    '/api/airport-photo?url=https%3A%2F%2Fairport-data.com%2Fimages%2Faircraft%2Fthumbnails%2Fx.jpg',
  );
});

async function installAirportPhoto(fetchImpl) {
  const plugin = airportDataPhotoProxy({ fetchImpl });
  let handler = null;
  plugin.configureServer({
    middlewares: {
      use(route, fn) {
        assert.equal(route, '/api/airport-photo');
        handler = fn;
      },
    },
  });
  return (req, res) => handler(req, res);
}

test('Airport-Data 图片代理：只转发 image/*，带 Referer，不落盘', async () => {
  const seen = [];
  const serve = await installAirportPhoto(async (url, opts) => {
    seen.push({ url, opts });
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name) =>
          name === 'content-type'
            ? 'image/jpeg'
            : name === 'content-length'
              ? '3'
              : null,
      },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]),
    };
  });
  const res = fakeRes();
  await serve(
    loopbackReq('/?url=https%3A%2F%2Fairport-data.com%2Fimages%2Fx.jpg'),
    res,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'image/jpeg');
  assert.equal(res.headers['cache-control'], 'private, max-age=600');
  assert.deepEqual([...res.body], [1, 2, 3]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://airport-data.com/images/x.jpg');
  assert.equal(seen[0].opts.headers.referer, 'https://airport-data.com/');

  const head = fakeRes();
  await serve(
    {
      ...loopbackReq('/?url=https%3A%2F%2Fairport-data.com%2Fimages%2Fx.jpg'),
      method: 'HEAD',
    },
    head,
  );
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
});

test('Airport-Data 图片代理：拒绝非白名单、非图片、跨域重定向', async () => {
  let calls = 0;
  const serve = await installAirportPhoto(async (url) => {
    calls += 1;
    if (url.includes('evil')) {
      return {
        ok: false,
        status: 302,
        headers: {
          get: (name) =>
            name === 'location' ? 'https://evil.example/x.jpg' : null,
        },
        body: null,
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      arrayBuffer: async () => new Uint8Array([1]),
    };
  });

  const blocked = fakeRes();
  await serve(loopbackReq('/?url=https%3A%2F%2Fevil.example%2Fx.jpg'), blocked);
  assert.equal(blocked.status, 404);
  assert.equal(calls, 0, '非白名单 URL 不触达上游');

  const wrongType = fakeRes();
  await serve(
    loopbackReq('/?url=https%3A%2F%2Fairport-data.com%2Fx.jpg'),
    wrongType,
  );
  assert.equal(wrongType.status, 404);

  const redirect = fakeRes();
  await serve(
    loopbackReq('/?url=https%3A%2F%2Fairport-data.com%2Fevil.jpg'),
    redirect,
  );
  assert.equal(redirect.status, 404);
  assert.equal(calls, 2);
});

test('Airport-Data 图片代理：同 URL 并发只下载一次', async () => {
  let fetchCalls = 0;
  const serve = await installAirportPhoto(async () => {
    fetchCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name) => (name === 'content-type' ? 'image/jpeg' : null),
      },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]),
    };
  });
  const url = '/?url=https%3A%2F%2Fairport-data.com%2Fimages%2Fshared.jpg';
  const results = await Promise.all(
    Array.from({ length: 5 }, () => {
      const res = fakeRes();
      return serve(loopbackReq(url), res).then(() => res);
    }),
  );
  assert.equal(fetchCalls, 1, 'same URL must share one upstream download');
  for (const res of results) {
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'image/jpeg');
    assert.deepEqual([...res.body], [1, 2, 3]);
  }
});

test('照片候选接受 Airport-Data 同源代理地址', () => {
  const proxy = airportDataProxySrc(
    'https://airport-data.com/images/aircraft/thumbnails/x.jpg',
  );
  const payload = {
    source: 'Airport-Data',
    photos: [{ thumbnail_large: { src: proxy }, src: proxy, link: proxy }],
  };
  assert.deepEqual(pickPhotoCandidates(payload), [proxy]);
  assert.equal(pickPhotoSrc(payload), proxy);
  assert.equal(pickPhotoEntries(payload)[0].src, proxy);
});

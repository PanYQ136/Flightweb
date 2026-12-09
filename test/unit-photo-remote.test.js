import test from 'node:test';
import assert from 'node:assert/strict';
import {
  photoApiUrl,
  photoMetaUrl,
  pickPhotoSrc,
  pickPhotoCandidates,
  fetchPhotoSrc,
  fetchPhotoCandidates,
} from '../src/data/planePhoto.js';
import { photoMetaProxy } from '../server/providers/aircraft/photo.js';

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

test('photoMetaUrl：同源端点 + hex 小写化，结果始终是上游原始 https 地址', () => {
  assert.equal(photoMetaUrl('780AB1'), '/api/photo-meta?hex=780ab1');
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

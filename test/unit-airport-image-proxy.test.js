import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { airportImageProxy } from '../server/providers/aircraft/airportImage.js';

function makeServer() {
  const routes = new Map();
  return {
    middlewares: {
      use(path, handler) {
        routes.set(path, handler);
      },
    },
    get(path) {
      return routes.get(path);
    },
  };
}

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.body = '';
  res.writableEnded = false;
  res.setHeader = (key, value) => {
    res.headers[String(key).toLowerCase()] = value;
  };
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    for (const [key, value] of Object.entries(headers))
      res.setHeader(key, value);
  };
  res.end = (chunk) => {
    res.body = chunk ?? '';
    res.writableEnded = true;
  };
  return res;
}

function makeReq(url) {
  return {
    method: 'GET',
    url,
    headers: { host: '127.0.0.1:4320' },
    socket: { remoteAddress: '127.0.0.1' },
    resume() {},
  };
}

function installProxy(fetchImpl) {
  const proxy = airportImageProxy({ fetchImpl });
  const server = makeServer();
  proxy.configureServer(server);
  return server.get('/api/airport-image');
}

test('机场照片代理：429 带标准 Retry-After，Cache-Control 不再拼接', async () => {
  const handler = installProxy(async () => {
    throw new Error('should not fetch');
  });
  for (let i = 0; i < 60; i += 1) {
    const res = makeRes();
    await handler(
      makeReq('/api/airport-image?url=https%3A%2F%2Fexample.com%2Fa.jpg'),
      res,
    );
    assert.equal(res.statusCode, 404);
  }
  const res = makeRes();
  await handler(
    makeReq('/api/airport-image?url=https%3A%2F%2Fexample.com%2Fa.jpg'),
    res,
  );
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['retry-after'], '10');
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('机场照片代理：上游失败返回 502，且不锁死后续重试', async () => {
  let fail = true;
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (fail) throw new Error('upstream down');
    if (String(url).includes('query.wikidata.org')) {
      return new globalThis.Response(
        JSON.stringify({
          results: {
            bindings: [
              {
                image: {
                  value:
                    'https://commons.wikimedia.org/wiki/Special:FilePath/Test.jpg',
                },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('commons.wikimedia.org/w/api.php')) {
      return new globalThis.Response(JSON.stringify({ query: { pages: {} } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const handler = installProxy(fetchImpl);

  const failed = makeRes();
  await handler(makeReq('/api/airport-image?icao=ZSPD'), failed);
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.headers['cache-control'], 'no-store');

  fail = false;
  const retried = makeRes();
  await handler(makeReq('/api/airport-image?icao=ZSPD'), retried);
  assert.equal(retried.statusCode, 200);
  assert.ok(JSON.parse(retried.body).src.startsWith('/api/airport-image?url='));
  assert.ok(calls.length >= 3, '恢复后应重新请求上游，而不是读失败缓存');
});

test('机场照片代理：同 key 并发只打一次上游', async () => {
  let wikidataCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('query.wikidata.org')) {
      wikidataCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new globalThis.Response(
        JSON.stringify({
          results: {
            bindings: [
              {
                image: {
                  value:
                    'https://commons.wikimedia.org/wiki/Special:FilePath/Test.jpg',
                },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('commons.wikimedia.org/w/api.php')) {
      return new globalThis.Response(JSON.stringify({ query: { pages: {} } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const handler = installProxy(fetchImpl);
  const responses = await Promise.all(
    Array.from({ length: 5 }, () => {
      const res = makeRes();
      return handler(makeReq('/api/airport-image?icao=ZBAA'), res).then(
        () => res,
      );
    }),
  );
  assert.equal(wikidataCalls, 1);
  for (const res of responses) assert.equal(res.statusCode, 200);
});

/**
 * FlightWeb OpenSky 免费缓存出口（Cloudflare Workers + D1 免费层）。
 *
 * 背景：OpenSky 的源站 194.209.200.34 对 Vercel（全部测试区域）与 Cloudflare
 * Workers 出网都直接丢包超时（UND_ERR_CONNECT_TIMEOUT / fetch timeout），因此
 * Cloudflare 边缘无法直接回源 OpenSky。GitHub Actions 公共 runner 出网实测
 * 200/1.1s 可取全球快照，所以采用：
 *   GitHub Actions（每约 80s 拉取 OpenSky 全球快照，带 OAuth token）
 *     -> POST /snapshot（Bearer RELAY_WRITE_SECRET）
 *     -> D1 snapshot 表（单行 JSON）
 *     -> FlightWeb Vercel API 读取 GET /snapshot
 * 本 Worker 不含任何 OpenSky 密钥；写入密钥只存在 Cloudflare Secret 与
 * GitHub Actions Secret。
 */
const REQUIRED_HEADER = 'x-flightweb-proxy';
const REQUIRED_VALUE = 'flightweb-v1';

function allowed(request, url) {
  return (
    request.headers.get(REQUIRED_HEADER) === REQUIRED_VALUE ||
    url.searchParams.get('k') === REQUIRED_VALUE
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'flightweb-opensky-snapshot' });
    }

    if (request.method === 'POST' && url.pathname === '/snapshot') {
      const expected = env.RELAY_WRITE_SECRET;
      const auth = request.headers.get('authorization') || '';
      if (!expected || auth !== `Bearer ${expected}`) {
        return Response.json(
          { ok: false, error: 'unauthorized' },
          { status: 401 },
        );
      }
      let body;
      try {
        body = await request.text();
        const parsed = JSON.parse(body);
        if (!parsed || !Array.isArray(parsed.states)) {
          return Response.json(
            { ok: false, error: 'states array required' },
            { status: 400 },
          );
        }
      } catch {
        return Response.json(
          { ok: false, error: 'invalid json' },
          { status: 400 },
        );
      }
      if (!env.OPENSKY_DB) {
        return Response.json(
          { ok: false, error: 'D1 binding missing' },
          { status: 500 },
        );
      }
      const now = Date.now();
      const count = JSON.parse(body).states.length;
      await env.OPENSKY_DB.prepare(
        'CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL, updated_at INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0)',
      ).run();
      await env.OPENSKY_DB.prepare(
        'INSERT INTO snapshot (id, body, updated_at, count) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at, count = excluded.count',
      )
        .bind(body, now, count)
        .run();
      return Response.json({ ok: true, states: count, updatedAt: now });
    }

    if (request.method === 'GET' && url.pathname === '/status') {
      if (!allowed(request, url)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!env.OPENSKY_DB) {
        return Response.json(
          { ok: false, error: 'D1 binding missing' },
          { status: 500 },
        );
      }
      try {
        const row = await env.OPENSKY_DB.prepare(
          'SELECT updated_at, count, length(body) AS bytes FROM snapshot WHERE id = 1',
        ).first();
        if (!row) {
          return Response.json(
            { ok: false, error: 'no snapshot yet' },
            { status: 503 },
          );
        }
        return Response.json({
          ok: true,
          updatedAt: row.updated_at,
          ageMs: Date.now() - row.updated_at,
          states: row.count,
          bytes: row.bytes,
        });
      } catch (e) {
        return Response.json(
          { ok: false, error: e?.message || 'status read failed' },
          { status: 500 },
        );
      }
    }

    if (request.method === 'GET' && url.pathname === '/snapshot') {
      if (!allowed(request, url)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!env.OPENSKY_DB) {
        return Response.json(
          { ok: false, error: 'D1 binding missing' },
          { status: 500 },
        );
      }
      try {
        const row = await env.OPENSKY_DB.prepare(
          'SELECT body, updated_at FROM snapshot WHERE id = 1',
        ).first();
        if (!row || !row.body) {
          return Response.json(
            { ok: false, error: 'no snapshot yet' },
            { status: 503 },
          );
        }
        return new Response(row.body, {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-snapshot-updated-at': String(row.updated_at),
          },
        });
      } catch (e) {
        return Response.json(
          { ok: false, error: e?.message || 'snapshot read failed' },
          { status: 500 },
        );
      }
    }

    return new Response('Not found', { status: 404 });
  },
};

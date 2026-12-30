export const config = { runtime: 'edge' };

export default async function handler(request) {
  const url = new URL(request.url);
  const mode = url.searchParams.get('mode') || 'anon';
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    let target =
      'https://opensky-network.org/api/states/all?extended=1';
    let init = {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    };
    if (mode === 'token') {
      target =
        'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
      init = {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=client_credentials&client_id=${encodeURIComponent(process.env.OPENSKY_CLIENT_ID || '')}&client_secret=${encodeURIComponent(process.env.OPENSKY_CLIENT_SECRET || '')}`,
        signal: controller.signal,
      };
    } else if (mode === 'cf') {
      target = 'https://www.cloudflare.com/';
      init = { method: 'GET', signal: controller.signal };
    }
    const r = await fetch(target, init);
    const ms = Date.now() - started;
    if (mode === 'token') {
      let data = null;
      try {
        data = await r.json();
      } catch {}
      return Response.json({
        mode,
        ok: r.ok,
        status: r.status,
        ms,
        hasToken: !!data?.access_token,
        error: r.ok ? null : data?.error_description || data?.error || null,
      });
    }
    const len = r.headers.get('content-length');
    await r.body?.cancel().catch(() => {});
    return Response.json({ mode, ok: r.ok, status: r.status, ms, contentLength: len });
  } catch (e) {
    return Response.json({
      mode,
      ok: false,
      ms: Date.now() - started,
      error: e?.message || String(e),
      name: e?.name || null,
      cause: e?.cause?.code || e?.cause?.message || null,
    });
  } finally {
    clearTimeout(timer);
  }
}
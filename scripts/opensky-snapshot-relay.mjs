/**
 * OpenSky 全球快照中转（GitHub Actions 免费公共 runner 出网）。
 *
 * Vercel 与 Cloudflare Workers 到 OpenSky 源站 194.209.200.34 的 TCP 连接
 * 都超时，而 GitHub Actions runner 实测 200/~1.1s 可取全球快照。本脚本在
 * 公共仓库的 Actions job 里循环拉取 OpenSky 全球 states/all（OAuth），把原始
 * JSON 写入 Cloudflare Worker + D1 快照缓存（RELAY_WRITE_URL）。
 *
 * 预算：OpenSky 注册用户约 4000 credits/day，states/all 每次 4 credits。
 * 根据 X-Rate-Limit-Remaining 与距离 UTC 零点的剩余秒数均匀安排间隔（45–100 s），
 * 既保证快照始终 <120 s（FlightWeb 的新鲜度门槛），也不提前耗尽当日额度。
 * 不打印任何密钥；所有敏感值来自 GitHub Actions Secrets。
 */
const TOKEN_URL =
  'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const STATES_URL = 'https://opensky-network.org/api/states/all?extended=1';
const MAX_RUNTIME_MS = Number(
  process.env.RELAY_MAX_RUNTIME_MS || 350 * 60 * 1000,
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function secondsUntilUtcMidnight(now = new Date()) {
  const next = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
  );
  return Math.max(1, Math.round((next - now.getTime()) / 1000));
}

export function computeIntervalSec(remainingRaw, now = new Date()) {
  const remaining = Number(remainingRaw);
  if (!Number.isFinite(remaining)) return 75;
  const maxRequests = Math.floor(Math.max(0, remaining - 80) / 4);
  if (maxRequests <= 0) return 100;
  const ideal = secondsUntilUtcMidnight(now) / maxRequests;
  return Math.max(45, Math.min(100, Math.floor(ideal)));
}

let token = null;
let tokenExpiry = 0;

async function getToken() {
  if (token && Date.now() < tokenExpiry - 120_000) return token;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: `grant_type=client_credentials&client_id=${encodeURIComponent(process.env.OPENSKY_CLIENT_ID || '')}&client_secret=${encodeURIComponent(process.env.OPENSKY_CLIENT_SECRET || '')}`,
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.access_token) {
        throw new Error(
          `OAuth HTTP ${res.status}: ${data?.error_description || data?.error || 'no token'}`,
        );
      }
      token = data.access_token;
      tokenExpiry = Date.now() + (Number(data.expires_in) || 1800) * 1000;
      return token;
    } catch (error) {
      if (attempt === 1) throw error;
      await sleep(1000);
    }
  }
}

async function main() {
  const relayUrl = String(process.env.RELAY_WRITE_URL || '').trim();
  const relaySecret = String(process.env.RELAY_WRITE_SECRET || '').trim();
  if (
    !process.env.OPENSKY_CLIENT_ID ||
    !process.env.OPENSKY_CLIENT_SECRET ||
    !relayUrl ||
    !relaySecret
  ) {
    throw new Error(
      'missing required secrets/env (OPENSKY_CLIENT_ID/SECRET, RELAY_WRITE_URL/SECRET)',
    );
  }
  const startedAt = Date.now();
  let cycles = 0;
  while (Date.now() - startedAt < MAX_RUNTIME_MS) {
    try {
      const accessToken = await getToken();
      const res = await fetch(STATES_URL, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(30_000),
      });
      const remaining = res.headers.get('x-rate-limit-remaining');
      if (res.status === 401) {
        token = null;
        tokenExpiry = 0;
        throw new Error('OpenSky HTTP 401; refreshing token');
      }
      if (res.status === 429) {
        const retryAfter =
          Number(
            res.headers.get('retry-after') ||
              res.headers.get('x-rate-limit-retry-after-seconds'),
          ) || 90;
        console.log(
          JSON.stringify({
            at: new Date().toISOString(),
            openSkyStatus: 429,
            remaining,
            sleepSec: retryAfter,
          }),
        );
        await sleep(Math.min(110, Math.max(15, retryAfter)) * 1000);
        continue;
      }
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        console.log(
          JSON.stringify({
            at: new Date().toISOString(),
            openSkyStatus: res.status,
            remaining,
            error: detail,
          }),
        );
        await sleep(8000);
        continue;
      }
      const body = await res.text();
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new Error(`OpenSky body not JSON (${body.length} bytes)`);
      }
      if (!Array.isArray(parsed.states))
        throw new Error('OpenSky body has no states array');

      const write = await fetch(relayUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${relaySecret}`,
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      const writeDetail = (await write.text().catch(() => '')).slice(0, 160);
      cycles++;
      const intervalSec = computeIntervalSec(remaining);
      const sourceAgeSec = Number.isFinite(Number(parsed.time))
        ? Math.max(0, Math.round(Date.now() / 1000 - Number(parsed.time)))
        : null;
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          cycle: cycles,
          openSkyStatus: res.status,
          states: parsed.states.length,
          sourceAgeSec,
          remaining: Number.isFinite(Number(remaining))
            ? Number(remaining)
            : null,
          writeStatus: write.status,
          writeOk: write.ok,
          sleepSec: intervalSec,
          writeDetail: write.ok ? undefined : writeDetail,
        }),
      );
      await sleep(intervalSec * 1000);
    } catch (error) {
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          error: error?.message || String(error),
          cause: error?.cause?.code || error?.cause?.message || null,
          sleepSec: 5,
        }),
      );
      await sleep(5000);
    }
  }
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      done: true,
      cycles,
      runtimeMs: Date.now() - startedAt,
    }),
  );
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exit(1);
});

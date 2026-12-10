/**
 * Read-only source-health endpoint. Exposes the static chain order plus the
 * runtime attempts recorded by source-chain.js, so “which source is active and
 * why did it switch” is inspectable without reading server logs.
 *
 * This is a diagnostics surface, not a control plane: it cannot change source
 * order or clear cooldowns.
 */

import {
  SOURCE_CHAINS,
  SOURCE_DURATION_BUCKETS,
  sourceHealthSnapshot,
  sourceMetricsSnapshot,
} from './source-chain.js';
import { admitSameSiteKeyless } from './same-site.js';
import { timingSafeEqual } from 'node:crypto';

/**
 * SLO values are deliberately server-owned constants: the browser's 30 s
 * refresh (src/app/createFlightsApp.js) and 600 s stale threshold
 * (src/layers/flights/policy.js) are the contract this endpoint reports.
 */
export const PIPELINE_SLO = Object.freeze({
  pollIntervalMs: 30_000,
  snapshotStaleMs: 600_000,
  sourceTimeoutMs: 8_000,
  targetAvailability: 0.99,
  targetP95Ms: 8_000,
  defaultCooldownMs: 30_000,
});

const METRICS_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

function methodAllowed(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  req.resume?.();
  res.writeHead(405, {
    'Content-Type': 'text/plain; charset=utf-8',
    Allow: 'GET, HEAD',
    'Cache-Control': 'no-store',
  });
  res.end('Method Not Allowed');
  return false;
}

function isLoopback(req) {
  const address = req.socket?.remoteAddress || '';
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1'
  );
}

function tokenMatches(expected, actual) {
  if (!expected || typeof actual !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * 运维端点鉴权（R-3）。
 *
 * 设 `FLIGHTWEB_METRICS_TOKEN` 时，必须带 `Authorization: Bearer <token>`
 * 或 `x-metrics-token`；未设时只允许本机回环访问，避免反代/内网把
 * `/api/metrics` 裸露给任意同站请求。浏览器同源 keyless 只作为第二道
 * 限制，不再单独放行非回环来源。
 */
function authorizeMetrics(req, res) {
  const expected = String(process.env.FLIGHTWEB_METRICS_TOKEN || '').trim();
  if (expected) {
    const auth = String(req.headers?.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const header = String(req.headers?.['x-metrics-token'] || '').trim();
    if (tokenMatches(expected, bearer) || tokenMatches(expected, header)) {
      return true;
    }
    res.writeHead(401, {
      'Content-Type': 'text/plain; charset=utf-8',
      'WWW-Authenticate': 'Bearer',
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : 'Unauthorized');
    return false;
  }
  if (isLoopback(req)) return true;
  res.writeHead(403, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(
    req.method === 'HEAD'
      ? undefined
      : 'Metrics endpoint is loopback-only; set FLIGHTWEB_METRICS_TOKEN',
  );
  return false;
}

function sendJson(req, res, body) {
  const text = JSON.stringify(body);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : text);
}

const escapeLabel = (value) =>
  String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');

function metricsText() {
  const now = Date.now();
  const rows = sourceMetricsSnapshot();
  const health = new Map(
    sourceHealthSnapshot().map((entry) => [
      `${entry.capability}:${entry.source}`,
      entry,
    ]),
  );
  const lines = [
    '# HELP flightweb_up Process is serving requests.',
    '# TYPE flightweb_up gauge',
    'flightweb_up 1',
    '# HELP flightweb_slo_poll_interval_seconds Expected browser poll interval.',
    '# TYPE flightweb_slo_poll_interval_seconds gauge',
    `flightweb_slo_poll_interval_seconds ${PIPELINE_SLO.pollIntervalMs / 1000}`,
    '# HELP flightweb_slo_snapshot_stale_seconds Snapshot age that counts as stale.',
    '# TYPE flightweb_slo_snapshot_stale_seconds gauge',
    `flightweb_slo_snapshot_stale_seconds ${PIPELINE_SLO.snapshotStaleMs / 1000}`,
    '# HELP flightweb_slo_source_timeout_seconds Per-source attempt timeout.',
    '# TYPE flightweb_slo_source_timeout_seconds gauge',
    `flightweb_slo_source_timeout_seconds ${PIPELINE_SLO.sourceTimeoutMs / 1000}`,
    '# HELP flightweb_source_attempts_total Source-chain attempts by result.',
    '# TYPE flightweb_source_attempts_total counter',
  ];
  for (const row of rows) {
    const labels = `capability="${escapeLabel(row.capability)}",source="${escapeLabel(row.source)}"`;
    lines.push(
      `flightweb_source_attempts_total{${labels},result="ok"} ${row.ok}`,
      `flightweb_source_attempts_total{${labels},result="failed"} ${row.failed}`,
      `flightweb_source_attempts_total{${labels},result="skipped_cooldown"} ${row.skippedCooldown}`,
    );
  }
  lines.push(
    '# HELP flightweb_source_duration_ms Attempt duration histogram.',
    '# TYPE flightweb_source_duration_ms histogram',
    '# HELP flightweb_source_duration_ms_total Cumulative attempt duration.',
    '# TYPE flightweb_source_duration_ms_total counter',
    '# HELP flightweb_source_duration_ms_max Largest observed attempt duration.',
    '# TYPE flightweb_source_duration_ms_max gauge',
    '# HELP flightweb_source_last_ok_timestamp_seconds Unix time of last success.',
    '# TYPE flightweb_source_last_ok_timestamp_seconds gauge',
    '# HELP flightweb_source_cooldown_seconds Remaining cooldown.',
    '# TYPE flightweb_source_cooldown_seconds gauge',
  );
  for (const row of rows) {
    const labels = `capability="${escapeLabel(row.capability)}",source="${escapeLabel(row.source)}"`;
    const state = health.get(`${row.capability}:${row.source}`);
    const lastOk = row.lastOkAt ? row.lastOkAt / 1000 : 0;
    const cooldown = Math.max(0, (state?.cooldownUntil || 0) - now) / 1000;
    for (let i = 0; i < SOURCE_DURATION_BUCKETS.length; i++) {
      lines.push(
        `flightweb_source_duration_ms_bucket{${labels},le="${SOURCE_DURATION_BUCKETS[i]}"} ${row.buckets[i]}`,
      );
    }
    lines.push(
      `flightweb_source_duration_ms_bucket{${labels},le="+Inf"} ${row.buckets[SOURCE_DURATION_BUCKETS.length]}`,
      `flightweb_source_duration_ms_count{${labels}} ${row.attempts}`,
      `flightweb_source_duration_ms_sum{${labels}} ${row.totalDurationMs}`,
      `flightweb_source_duration_ms_total{${labels}} ${row.totalDurationMs}`,
      `flightweb_source_duration_ms_max{${labels}} ${row.maxDurationMs}`,
      `flightweb_source_last_ok_timestamp_seconds{${labels}} ${lastOk}`,
      `flightweb_source_cooldown_seconds{${labels}} ${cooldown}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function sourceHealthProxy() {
  const install = (server) => {
    server.middlewares.use('/api/sources/health', (req, res) => {
      if (!methodAllowed(req, res)) return;
      if (!authorizeMetrics(req, res)) return;
      if (admitSameSiteKeyless(req, res)) return;
      sendJson(req, res, {
        chains: SOURCE_CHAINS,
        slo: PIPELINE_SLO,
        health: sourceHealthSnapshot(),
        metrics: sourceMetricsSnapshot(),
        now: Date.now(),
      });
    });
    server.middlewares.use('/api/metrics', (req, res) => {
      if (!methodAllowed(req, res)) return;
      if (!authorizeMetrics(req, res)) return;
      if (admitSameSiteKeyless(req, res)) return;
      const body = metricsText();
      res.writeHead(200, {
        'Content-Type': METRICS_TYPE,
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  };
  return {
    name: 'source-health',
    configureServer: install,
    configurePreviewServer: install,
  };
}

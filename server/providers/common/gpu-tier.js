/**
 * `/api/gpu-tier` recording endpoint shared by Vite dev/preview and server.mjs.
 *
 * The production host used to own this route inline, so the same page running
 * under Vite silently lost its GPU-tier evidence log. Keep one implementation
 * here: a bounded append-only JSONL file under `<root>/_logs`, a same-site
 * gate, and a small per-IP limiter so a script cannot fill the disk.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { admitSameSiteKeyless } from './same-site.js';
import { clientNetworkKey, makeRateLimiter } from './rate-limit.js';

const MAX_BYTES = 128 * 1024;
const allow = makeRateLimiter({
  windowMs: 60_000,
  max: 6,
  globalMax: 60,
});

function appendBoundedLine(file, line) {
  try {
    if (statSync(file).size + line.length + 1 > MAX_BYTES) {
      renameSync(file, `${file}.1`);
    }
  } catch {
    /* 文件尚不存在 */
  }
  appendFileSync(file, `${line}\n`);
}

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

/**
 * @param {{ root?: string }} [options]
 * @returns {{ name: string, configureServer: Function, configurePreviewServer: Function }}
 */
export function gpuTierProxy({ root = process.cwd() } = {}) {
  const logDir = join(root, '_logs');

  const install = (server) => {
    server.middlewares.use('/api/gpu-tier', (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, {
          'content-type': 'text/plain; charset=utf-8',
          allow: 'POST',
          'cache-control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : 'Method Not Allowed');
        return;
      }
      // 只收本页面的同源 POST：跨站页面不得借它刷日志。
      if (admitSameSiteKeyless(req, res)) return;
      if (!allow(clientNetworkKey(req))) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '10',
        });
        res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
        return;
      }

      let body = '';
      let overflow = false;
      req.on('data', (chunk) => {
        if (overflow) return;
        body += chunk;
        if (body.length > 64 * 1024) {
          overflow = true;
          body = '';
          req.resume();
          sendJson(res, 413, { error: 'payload-too-large' });
        }
      });
      req.on('end', () => {
        if (overflow) return;
        try {
          const parsed = JSON.parse(body || '{}');
          const line = JSON.stringify({
            tier: String(parsed.tier || '').slice(0, 16),
            reason: String(parsed.reason || '').slice(0, 16),
            fps: Number(parsed.fps) || 0,
            renderer: String(parsed.renderer || '').slice(0, 200),
            at: String(parsed.at || new Date().toISOString()).slice(0, 40),
          });
          mkdirSync(logDir, { recursive: true });
          appendBoundedLine(join(logDir, 'gpu-tier.json'), line);
          sendJson(res, 204);
        } catch {
          sendJson(res, 400, { error: 'bad-json' });
        }
      });
    });
  };

  return {
    name: 'flight-gpu-tier',
    configureServer: install,
    configurePreviewServer: install,
  };
}

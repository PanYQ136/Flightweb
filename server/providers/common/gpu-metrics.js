/**
 * `/api/gpu` — 本机 GPU 实时遥测（只读、同源）。
 *
 * 数据来自 NVIDIA 官方 `nvidia-smi`；当前设备没有 NVIDIA 驱动、没有该命令或
 * 查询失败时返回 `available: false`，绝不伪造显存/温度/功率数值。
 * Vite dev/preview 与 server.mjs 共用本插件，服务端缓存 900ms 避免每次轮询
 * 都 fork 子进程；失败结果缓存 5s，避免无 GPU 机器反复尝试。
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sendJson } from './http.js';

const execFileAsync = promisify(execFile);

export const GPU_SMI_TIMEOUT_MS = 2500;
export const GPU_SMI_CACHE_MS = 900;
export const GPU_SMI_UNAVAILABLE_CACHE_MS = 5000;

export const GPU_QUERY_FIELDS = Object.freeze([
  'name',
  'driver_version',
  'pstate',
  'temperature.gpu',
  'fan.speed',
  'utilization.gpu',
  'utilization.memory',
  'memory.used',
  'memory.total',
  'memory.free',
  'power.draw',
  'power.limit',
  'power.max_limit',
  'clocks.current.graphics',
  'clocks.max.graphics',
  'clocks.current.memory',
  'clocks.max.memory',
  'pcie.link.gen.current',
  'pcie.link.gen.max',
  'pcie.link.width.current',
  'pcie.link.width.max',
]);

function textCell(value) {
  const s = String(value ?? '').trim();
  return s && !/^\[.*\]$/.test(s) ? s : null;
}

function numberCell(value) {
  const s = textCell(value);
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function vendorFromName(name) {
  if (!name) return null;
  if (/nvidia/i.test(name)) return 'NVIDIA';
  if (/amd|radeon/i.test(name)) return 'AMD';
  if (/intel/i.test(name)) return 'Intel';
  return null;
}

/**
 * Parse one line of:
 * `nvidia-smi --query-gpu=<GPU_QUERY_FIELDS> --format=csv,noheader,nounits`
 * Returns null when the line cannot be trusted as a complete GPU record.
 */
export function parseNvidiaSmiCsv(stdout) {
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .map((row) => row.trim())
    .find(Boolean);
  if (!line) return null;
  const cols = line.split(',').map((cell) => cell.trim());
  if (cols.length < GPU_QUERY_FIELDS.length) return null;
  const name = textCell(cols[0]);
  if (!name) return null;

  const vramUsedMB = numberCell(cols[7]);
  const vramTotalMB = numberCell(cols[8]);
  const vramFreeMB = numberCell(cols[9]);
  const vramPct =
    vramUsedMB !== null && vramTotalMB !== null && vramTotalMB > 0
      ? round1((vramUsedMB / vramTotalMB) * 100)
      : null;

  return {
    name,
    vendor: vendorFromName(name),
    driverVersion: textCell(cols[1]),
    pstate: textCell(cols[2]),
    temperatureC: numberCell(cols[3]),
    fanPct: numberCell(cols[4]),
    utilizationPct: numberCell(cols[5]),
    memoryUtilizationPct: numberCell(cols[6]),
    vramUsedMB,
    vramTotalMB,
    vramFreeMB,
    vramPct,
    powerW: numberCell(cols[10]),
    powerLimitW: numberCell(cols[11]),
    powerMaxW: numberCell(cols[12]),
    graphicsClockMHz: numberCell(cols[13]),
    graphicsClockMaxMHz: numberCell(cols[14]),
    memoryClockMHz: numberCell(cols[15]),
    memoryClockMaxMHz: numberCell(cols[16]),
    pcieGen: numberCell(cols[17]),
    pcieGenMax: numberCell(cols[18]),
    pcieWidth: numberCell(cols[19]),
    pcieWidthMax: numberCell(cols[20]),
  };
}

/**
 * Build the real nvidia-smi runner. On Windows the absolute System32 path is
 * tried before PATH so a spoofed executable earlier in PATH cannot be picked.
 */
export function createNvidiaSmiQuery({
  execImpl = execFileAsync,
  platform = process.platform,
  env = process.env,
} = {}) {
  const args = [
    `--query-gpu=${GPU_QUERY_FIELDS.join(',')}`,
    '--format=csv,noheader,nounits',
  ];
  const rawCandidates =
    platform === 'win32'
      ? [
          join(
            env.SystemRoot || env.windir || 'C:\\Windows',
            'System32',
            'nvidia-smi.exe',
          ),
          'nvidia-smi.exe',
          'nvidia-smi',
        ]
      : ['/usr/bin/nvidia-smi', 'nvidia-smi'];
  const candidates = [...new Set(rawCandidates)];

  return async () => {
    let lastCode = 'unavailable';
    for (const file of candidates) {
      try {
        const { stdout } = await execImpl(file, args, {
          timeout: GPU_SMI_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 64 * 1024,
        });
        const gpu = parseNvidiaSmiCsv(stdout);
        if (gpu) return { ok: true, gpu };
        return { ok: false, error: 'nvidia-smi-empty' };
      } catch (error) {
        lastCode = String(error?.code || 'nvidia-smi-failed');
        // Only "not found / not executable" should fall through to the next path.
        if (lastCode !== 'ENOENT' && lastCode !== 'EACCES') break;
      }
    }
    return { ok: false, error: lastCode };
  };
}

/**
 * Cache + in-flight coalescing around the nvidia-smi query.
 * Payload shape is intentionally flat for cheap client parsing:
 * `{ ok, available, source, timestamp, gpu, error? }`.
 */
export function createGpuMetricsService({
  query = createNvidiaSmiQuery(),
  now = () => Date.now(),
  cacheMs = GPU_SMI_CACHE_MS,
  unavailableCacheMs = GPU_SMI_UNAVAILABLE_CACHE_MS,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  let inFlight = null;

  async function refresh() {
    let result;
    try {
      result = await query();
    } catch (error) {
      result = { ok: false, error: String(error?.code || 'query-failed') };
    }
    const available = Boolean(result?.ok && result?.gpu?.name);
    const at = now();
    const payload = {
      ok: true,
      available,
      source: 'nvidia-smi',
      timestamp: at,
      gpu: available ? result.gpu : null,
      ...(available ? {} : { error: String(result?.error || 'unavailable') }),
    };
    cached = payload;
    cachedAt = at;
    return payload;
  }

  function get() {
    const at = now();
    const ttl = cached?.available ? cacheMs : unavailableCacheMs;
    if (cached && at - cachedAt < ttl) return Promise.resolve(cached);
    if (inFlight) return inFlight;
    inFlight = refresh().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return { get };
}

const installGpuMetrics = (server, service) => {
  server.middlewares.use('/api/gpu', async (req, res) => {
    const path = String(req.url || '/').split('?')[0] || '/';
    if (path !== '/' && path !== '') {
      sendJson(req, res, 404, { error: 'not-found' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {
        'content-type': 'text/plain; charset=utf-8',
        allow: 'GET, HEAD',
        'cache-control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : 'Method Not Allowed');
      return;
    }
    const payload = await service.get();
    sendJson(req, res, 200, payload);
  });
};

/**
 * @param {{ root?: string, service?: ReturnType<typeof createGpuMetricsService> }} [options]
 */
export function gpuMetricsProxy({ service = createGpuMetricsService() } = {}) {
  return {
    name: 'flight-gpu-metrics',
    configureServer(server) {
      installGpuMetrics(server, service);
    },
    configurePreviewServer(server) {
      installGpuMetrics(server, service);
    },
  };
}

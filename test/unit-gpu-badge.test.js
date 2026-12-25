/**
 * GPU 独立徽标与 `/api/gpu` 遥测回归：
 *  - nvidia-smi CSV 解析、缓存 / 并发合并 / 失败降级、HTTP 方法限制；
 *  - 遥测归一化、60 点历史、指标域、SVG 曲线与格式化；
 *  - 独立 #gpu-badge 迷你态全名、悬停展开 / 移出收起、轮询开关、键盘可达；
 *  - nvidia-smi 不可用 / 请求失败时只显示中文降级卡，不伪造数值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GPU_QUERY_FIELDS,
  GPU_SMI_CACHE_MS,
  GPU_SMI_UNAVAILABLE_CACHE_MS,
  createGpuMetricsService,
  createNvidiaSmiQuery,
  gpuMetricsProxy,
  parseNvidiaSmiCsv,
} from '../server/providers/common/gpu-metrics.js';
import {
  GPU_HISTORY_LIMIT,
  SPARK_GEOMETRY,
  buildSparklinePath,
  createGpuHistory,
  formatClockPair,
  formatFan,
  formatGpuTime,
  formatPcieLink,
  formatPowerW,
  formatTempC,
  formatVramGb,
  formatVramHeadline,
  historyValues,
  metricDomain,
  normalizeGpuTelemetry,
} from '../src/ui/gpuTelemetry.js';
import { createGpuBadge } from '../src/ui/gpuBadge.js';
import {
  OVERLAP_HIDDEN_ATTR,
  createOverlapHider,
  rectsIntersect,
} from '../src/ui/overlapHider.js';

const REAL_LINE =
  'NVIDIA GeForce RTX 3060 Laptop GPU, 621.24, P5, 57.03, [N/A], 31, 22, 2372, 6144, 3623, 15.92, [N/A], 95.00, 450, 2100, 810, 7001, 2, 3, 8, 16';

function makePayload(overrides = {}) {
  return {
    ok: true,
    available: true,
    source: 'nvidia-smi',
    timestamp: 1_700_000_000_000,
    gpu: parseNvidiaSmiCsv(REAL_LINE),
    ...overrides,
  };
}

function jsonResponse(payload, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => payload };
}

// ---------------------------------------------------------------------------
// Fake DOM（gpuBadge 只用到少量标准接口，测试不引第三方依赖）
// ---------------------------------------------------------------------------
class FakeNode {
  constructor(tag, doc, ns = null) {
    this.tagName = String(tag).toUpperCase();
    this.ns = ns;
    this.doc = doc;
    this.id = '';
    this.className = '';
    this.textContent = '';
    this.hidden = false;
    this.tabIndex = -1;
    this.inert = false;
    this.dataset = {};
    this.attrs = new Map();
    this.children = [];
    this.parent = null;
    this.listeners = new Map();
    this.style = {
      props: new Map(),
      visibility: '',
      transformOrigin: '',
      setProperty(name, value) {
        this.props.set(name, String(value));
      },
      removeProperty(name) {
        this.props.delete(name);
      },
      getPropertyValue(name) {
        return this.props.get(name) || '';
      },
    };
  }
  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.doc.body) return true;
      node = node.parent;
    }
    return false;
  }
  setAttribute(name, value) {
    this.attrs.set(String(name), String(value));
  }
  getAttribute(name) {
    return this.attrs.has(String(name)) ? this.attrs.get(String(name)) : null;
  }
  removeAttribute(name) {
    this.attrs.delete(String(name));
  }
  appendChild(child) {
    if (child.parent) child.remove();
    child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }
  remove() {
    if (!this.parent) return;
    const i = this.parent.children.indexOf(this);
    if (i >= 0) this.parent.children.splice(i, 1);
    this.parent = null;
  }
  contains(target) {
    let node = target;
    while (node) {
      if (node === this) return true;
      node = node.parent;
    }
    return false;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  getBoundingClientRect() {
    return { width: 300, height: 44, left: 0, top: 0, right: 300, bottom: 44 };
  }
  querySelector() {
    return null;
  }
}

function createFakeEnv() {
  const docListeners = new Map();
  const winListeners = new Map();
  const make = (tag, ns = null) => new FakeNode(tag, doc, ns);
  const doc = {
    hidden: false,
    body: null,
    defaultView: null,
    createElement: (tag) => make(tag),
    createElementNS: (_ns, tag) => make(tag, _ns),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
    listenerCount(type) {
      return docListeners.get(type)?.size ?? 0;
    },
  };
  doc.body = make('body');
  const win = {
    AbortController: globalThis.AbortController,
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  doc.defaultView = win;
  const host = make('div');
  doc.body.appendChild(host);
  return { doc, win, host };
}

function emit(node, type, event = {}) {
  for (const fn of [...(node.listeners.get(type) ?? [])]) fn(event);
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function findByClass(root, cls) {
  let found = null;
  walk(root, (node) => {
    if (found) return;
    const c = node.className || node.getAttribute?.('class') || '';
    if (String(c).split(/\s+/).includes(cls)) found = node;
  });
  return found;
}

function findAllByClass(root, cls, out = []) {
  walk(root, (node) => {
    const c = node.className || node.getAttribute?.('class') || '';
    if (String(c).split(/\s+/).includes(cls)) out.push(node);
  });
  return out;
}

const t = (key, params = {}) => {
  const map = {
    'VRAM usage': '显存占用',
    'GPU temperature': 'GPU 温度',
    'Power draw': '实时功耗',
    'GPU utilization': 'GPU 利用率',
    'Driver version': '驱动版本',
    'P-state': '性能状态',
    'Core clock': '核心频率',
    'Memory clock': '显存频率',
    'Power limit': '功耗上限',
    'VRAM total': '显存总量',
    'Fan speed': '风扇转速',
    'PCIe link': 'PCIe 链路',
    'Live telemetry': '实时遥测',
    Unavailable: '暂不可用',
    'Telemetry read failed': '遥测读取失败',
    'GPU details': 'GPU 详情',
    'Peak {value}': '峰值 {value}',
    'Limit {value}': '上限 {value}',
    '{value} free': '剩余 {value}',
    'Memory {value}': '显存 {value}',
    Updated: '更新时间',
    'Data source': '数据源',
    'Last 60 seconds': '最近 60 秒',
    'GPU telemetry unavailable': '实时 GPU 遥测不可用',
    'This device does not expose NVIDIA GPU telemetry (nvidia-smi).':
      '当前设备未提供 NVIDIA GPU 遥测（nvidia-smi）。',
    'Check that the local server is running and try again.':
      '请检查本地服务是否运行后重试。',
    'GPU model unreadable': 'GPU 型号不可读',
  };
  return (map[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => params[k] ?? '');
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// 服务端：nvidia-smi 解析 / 缓存 / 降级 / HTTP
// ---------------------------------------------------------------------------
test('gpu-metrics: parseNvidiaSmiCsv 解析真实输出与 N/A 占位', () => {
  const gpu = parseNvidiaSmiCsv(`${REAL_LINE}\n`);
  assert.equal(gpu.name, 'NVIDIA GeForce RTX 3060 Laptop GPU');
  assert.equal(gpu.vendor, 'NVIDIA');
  assert.equal(gpu.driverVersion, '621.24');
  assert.equal(gpu.pstate, 'P5');
  assert.equal(gpu.temperatureC, 57.03);
  assert.equal(gpu.fanPct, null);
  assert.equal(gpu.powerW, 15.92);
  assert.equal(gpu.powerLimitW, null);
  assert.equal(gpu.powerMaxW, 95);
  assert.equal(gpu.vramUsedMB, 2372);
  assert.equal(gpu.vramTotalMB, 6144);
  assert.equal(gpu.vramFreeMB, 3623);
  assert.equal(gpu.vramPct, 38.6);
  assert.equal(gpu.pcieGen, 2);
  assert.equal(gpu.pcieGenMax, 3);
  assert.equal(gpu.pcieWidth, 8);
  assert.equal(gpu.pcieWidthMax, 16);
  assert.equal(parseNvidiaSmiCsv(''), null);
  assert.equal(parseNvidiaSmiCsv('NVIDIA RTX, 1, 2'), null);
});

test('gpu-metrics: service 900ms 缓存、并发合并、失败 5s 降级', async () => {
  let clock = 1000;
  let calls = 0;
  let pendingResolve = null;
  const service = createGpuMetricsService({
    now: () => clock,
    query: () => {
      calls += 1;
      return new Promise((resolve) => {
        pendingResolve = resolve;
      });
    },
  });
  const first = service.get();
  const second = service.get();
  assert.strictEqual(first, second, '并发调用共享同一 in-flight');
  pendingResolve({ ok: true, gpu: parseNvidiaSmiCsv(REAL_LINE) });
  const payload = await first;
  assert.equal(calls, 1);
  assert.equal(payload.ok, true);
  assert.equal(payload.available, true);
  assert.equal(payload.gpu.name, 'NVIDIA GeForce RTX 3060 Laptop GPU');
  clock += GPU_SMI_CACHE_MS - 1;
  await service.get();
  assert.equal(calls, 1, '缓存窗口内不再 query');
  clock += 2;
  const next = service.get();
  pendingResolve({ ok: false, error: 'nvidia-smi-missing' });
  const failed = await next;
  assert.equal(calls, 2);
  assert.equal(failed.available, false);
  assert.equal(failed.gpu, null);
  assert.equal(failed.error, 'nvidia-smi-missing');
  clock += GPU_SMI_UNAVAILABLE_CACHE_MS - 1;
  await service.get();
  assert.equal(calls, 2, '不可用结果缓存 5 秒');
  clock += 2;
  const after = service.get();
  pendingResolve({ ok: true, gpu: parseNvidiaSmiCsv(REAL_LINE) });
  assert.equal((await after).available, true);
  assert.equal(calls, 3);
});

test('gpu-metrics: query 抛错、Windows 候选路径回退与空输出', async () => {
  const service = createGpuMetricsService({
    query: async () => {
      throw Object.assign(new Error('boom'), { code: 'EFAIL' });
    },
  });
  const failed = await service.get();
  assert.equal(failed.available, false);
  assert.equal(failed.gpu, null);
  assert.equal(failed.error, 'EFAIL');

  const calls = [];
  const query = createNvidiaSmiQuery({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Win' },
    execImpl: async (file, args) => {
      calls.push({ file, args });
      if (calls.length === 1)
        throw Object.assign(new Error('no'), { code: 'ENOENT' });
      return { stdout: REAL_LINE };
    },
  });
  const result = await query();
  assert.equal(result.ok, true);
  assert.equal(calls[0].file, 'C:\\Win\\System32\\nvidia-smi.exe');
  assert.equal(calls[1].file, 'nvidia-smi.exe');
  assert.equal(calls[0].args[0], `--query-gpu=${GPU_QUERY_FIELDS.join(',')}`);

  const empty = createNvidiaSmiQuery({
    platform: 'linux',
    execImpl: async () => ({ stdout: 'not-a-valid-line' }),
  });
  assert.deepEqual(await empty(), { ok: false, error: 'nvidia-smi-empty' });
});

test('gpu-metrics: /api/gpu 中间件只允许 GET/HEAD，子路径 404', async () => {
  let middleware = null;
  const plugin = gpuMetricsProxy({
    service: { get: async () => makePayload() },
  });
  plugin.configureServer({
    middlewares: {
      use(path, fn) {
        middleware = { path, fn };
      },
    },
  });
  assert.equal(plugin.name, 'flight-gpu-metrics');
  assert.equal(middleware.path, '/api/gpu');
  const call = async (method, url) => {
    const res = {
      statusCode: 0,
      headers: {},
      body: undefined,
      setHeader(k, v) {
        this.headers[k] = v;
      },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
      },
      end(body) {
        this.body = body;
      },
    };
    await middleware.fn({ method, url }, res);
    return res;
  };
  const get = await call('GET', '/');
  assert.equal(get.statusCode, 200);
  assert.equal(JSON.parse(get.body).available, true);
  const head = await call('HEAD', '/?x=1');
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, undefined);
  const post = await call('POST', '/');
  assert.equal(post.statusCode, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
  const missing = await call('GET', '/other');
  assert.equal(missing.statusCode, 404);
});

// ---------------------------------------------------------------------------
// 前端纯数据层
// ---------------------------------------------------------------------------
test('gpuTelemetry: 归一化、历史去重裁剪、域与曲线', () => {
  const payload = makePayload();
  const sample = normalizeGpuTelemetry(payload);
  assert.equal(sample.vramPct, 38.6);
  assert.equal(sample.fanPct, null);
  assert.equal(sample.timestamp, payload.timestamp);
  assert.equal(normalizeGpuTelemetry({ available: false, gpu: null }), null);
  assert.equal(
    normalizeGpuTelemetry({ available: true, gpu: { temperatureC: 50 } }),
    null,
    '无 GPU 名称不可信',
  );
  const fallbackTime = normalizeGpuTelemetry(
    {
      available: true,
      gpu: { name: 'GPU X', vramUsedMB: 1024, vramTotalMB: 4096 },
    },
    123456,
  );
  assert.equal(fallbackTime.vramPct, 25);
  assert.equal(fallbackTime.timestamp, 123456);
  assert.equal(fallbackTime.powerW, null);

  const history = createGpuHistory(3);
  for (let i = 0; i < 5; i += 1) {
    history.push({ timestamp: i, temperatureC: 40 + i });
  }
  assert.deepEqual(historyValues(history.samples, 'temperature'), [42, 43, 44]);
  history.push({ timestamp: 4, temperatureC: 99 });
  assert.equal(history.samples.length, 3);
  assert.equal(history.samples.at(-1).temperatureC, 99);
  assert.equal(GPU_HISTORY_LIMIT, 60);

  assert.deepEqual(metricDomain('vram', [10, 50]), {
    min: 0,
    max: 100,
    unit: '%',
  });
  assert.deepEqual(metricDomain('utilization', []), {
    min: 0,
    max: 100,
    unit: '%',
  });
  const tempDomain = metricDomain('temperature', [57, 61]);
  assert.equal(tempDomain.unit, '°C');
  assert.ok(tempDomain.min <= 57 && tempDomain.max >= 61);
  assert.deepEqual(
    metricDomain('power', [15.92, 30], sample),
    { min: 0, max: 40, unit: 'W' },
    'power.limit 缺失时按峰值 1.2 倍取整，不用 max_limit 压扁曲线',
  );
  assert.deepEqual(
    metricDomain('power', [15.92, 30], {
      powerLimitW: 95,
      powerMaxW: 95,
    }),
    { min: 0, max: 95, unit: 'W' },
    'power.limit 存在时用 limit 作上限',
  );
  assert.deepEqual(metricDomain('power', [15.92], null), {
    min: 0,
    max: 20,
    unit: 'W',
  });

  const empty = buildSparklinePath([], metricDomain('vram'));
  assert.equal(empty.line, '');
  assert.equal(empty.area, '');
  assert.equal(empty.dot, null);
  const single = buildSparklinePath([50], metricDomain('vram'));
  assert.match(single.line, /^M2\.00 /);
  assert.ok(single.dot && single.dot.x === SPARK_GEOMETRY.right);
  const multi = buildSparklinePath([10, 40, 25, 60], metricDomain('vram'));
  assert.match(multi.line, / Q/);
  assert.match(multi.area, / Z$/);
  assert.equal(multi.dot.x, SPARK_GEOMETRY.right);
});

test('gpuTelemetry: 格式化函数不编造缺失值', () => {
  assert.equal(formatVramGb(1024), '1.0 GB');
  assert.equal(formatVramGb(500), '500 MB');
  assert.equal(formatVramGb(null), '—');
  assert.equal(
    formatVramHeadline({ vramUsedMB: 2372, vramTotalMB: 6144 }),
    '2.3 GB / 6.0 GB',
  );
  assert.equal(formatTempC(57.03), '57°C');
  assert.equal(formatTempC(undefined), '—');
  assert.equal(formatPowerW(15.92), '15.9 W');
  assert.equal(formatPowerW(150), '150 W');
  assert.equal(formatClockPair(450, 2100), '450 / 2100 MHz');
  assert.equal(formatClockPair(null, 2100), '—');
  assert.equal(formatPcieLink({ pcieGen: 2, pcieWidth: 8 }), 'Gen 2 ×8');
  assert.equal(formatPcieLink({ pcieGen: null, pcieWidth: 8 }), '—');
  assert.equal(formatFan(null), '—');
  assert.equal(formatFan(42), '42%');
  assert.equal(formatGpuTime(null), '—');
  assert.match(formatGpuTime(1_700_000_000_000), /^\d{2}:\d{2}:\d{2}$/);
});

// ---------------------------------------------------------------------------
// HUD 功能组件重叠避让 + 徽标 DOM / 悬停 / 轮询 / 降级
// ---------------------------------------------------------------------------
function overlapNode(id, rect, hidden = false) {
  const attrs = new Map();
  return {
    id,
    hidden,
    rect,
    setAttribute(name, value) {
      attrs.set(String(name), String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    removeAttribute(name) {
      attrs.delete(String(name));
    },
    getBoundingClientRect() {
      return this.rect;
    },
  };
}

test('overlapHider: 只临时隐藏与展开矩形真实相交的可见功能组件', () => {
  assert.equal(
    rectsIntersect(
      { left: 0, top: 0, right: 100, bottom: 100 },
      { left: 100, top: 10, right: 200, bottom: 50 },
    ),
    false,
    '仅边缘相接不算重叠',
  );
  const controls = overlapNode('map-controls', {
    left: 100,
    top: 60,
    right: 380,
    bottom: 100,
  });
  const tools = overlapNode('map-tools', {
    left: 388,
    top: 60,
    right: 428,
    bottom: 200,
  });
  const hiddenWeather = overlapNode(
    'weather-suite',
    { left: 100, top: 60, right: 300, bottom: 200 },
    true,
  );
  const doc = { querySelectorAll: () => [controls, tools, hiddenWeather] };
  const hider = createOverlapHider({ doc, exclude: null });

  const badge = { left: 0, top: 0, right: 380, bottom: 200 };
  hider.update(badge);
  assert.equal(controls.hasAttribute(OVERLAP_HIDDEN_ATTR), true);
  assert.equal(tools.hasAttribute(OVERLAP_HIDDEN_ATTR), false);
  assert.equal(hiddenWeather.hasAttribute(OVERLAP_HIDDEN_ATTR), false);
  assert.deepEqual(hider.hidden, [controls]);

  // 矩形移开 → 之前隐藏的组件恢复。
  hider.update({ left: 0, top: 0, right: 80, bottom: 200 });
  assert.equal(controls.hasAttribute(OVERLAP_HIDDEN_ATTR), false);
  assert.deepEqual(hider.hidden, []);

  // 再次重叠 → 隐藏；restore 清理干净。
  hider.update(badge);
  assert.equal(controls.hasAttribute(OVERLAP_HIDDEN_ATTR), true);
  hider.restore();
  assert.equal(controls.hasAttribute(OVERLAP_HIDDEN_ATTR), false);
  assert.equal(hider.hidden.length, 0);
});

test('gpuBadge: 悬停展开时临时隐藏重叠组件，移出收齐后恢复', async () => {
  const { doc, win, host } = createFakeEnv();
  const controls = overlapNode('map-controls', {
    left: 100,
    top: 40,
    right: 350,
    bottom: 90,
  });
  doc.querySelectorAll = () => [controls];
  let badge;
  try {
    badge = createGpuBadge({
      host,
      t,
      gpuLabel: 'NVIDIA GeForce RTX 3060 Laptop GPU',
      doc,
      win,
      fetchImpl: async () => jsonResponse(makePayload()),
      pollOpenMs: 1000,
      pollIdleMs: 4000,
      overlapExpandMs: 10,
      overlapCollapseMs: 10,
    });
    await sleep(0);
    const root = badge.element;
    assert.equal(controls.hasAttribute(OVERLAP_HIDDEN_ATTR), false);

    emit(root, 'pointerenter', { pointerType: 'mouse' });
    assert.equal(
      controls.hasAttribute(OVERLAP_HIDDEN_ATTR),
      true,
      '展开第一帧前即隐藏重叠组件',
    );

    emit(root, 'pointerleave', { pointerType: 'mouse' });
    await sleep(290 + 30);
    assert.equal(root.dataset.expanded, 'false');
    assert.equal(
      controls.hasAttribute(OVERLAP_HIDDEN_ATTR),
      false,
      '收起动画结束后恢复隐藏组件',
    );

    // 展开中直接 dispose 也必须恢复组件，避免残留隐藏态。
    emit(root, 'pointerenter', { pointerType: 'mouse' });
    assert.equal(controls.hasAttribute(OVERLAP_HIDDEN_ATTR), true);
  } finally {
    badge?.dispose();
  }
  assert.equal(controls.hasAttribute(OVERLAP_HIDDEN_ATTR), false);
});

test('gpuBadge: 独立全名迷你态、悬停展开曲线、移出收起与销毁清理', async () => {
  const { doc, win, host } = createFakeEnv();
  let fetchCount = 0;
  const payload = makePayload();
  const badge = createGpuBadge({
    host,
    t,
    gpuLabel: 'NVIDIA GeForce RTX 3060 Laptop GPU',
    doc,
    win,
    fetchImpl: async () => {
      fetchCount += 1;
      return jsonResponse(payload);
    },
    pollOpenMs: 12,
    pollIdleMs: 40,
  });
  const root = badge.element;
  let countBeforeDispose = 0;
  try {
    assert.equal(root.id, 'gpu-badge');
    assert.equal(host.contains(root), true);
    assert.equal(root.dataset.expanded, 'false');
    assert.equal(root.getAttribute('aria-expanded'), 'false');
    assert.equal(root.getAttribute('aria-controls'), 'gpu-fold');
    assert.equal(root.style.getPropertyValue('--gpu-mini-w'), '300px');
    const label = findByClass(root, 'gpu-name');
    assert.equal(label.id, 'gpu-label');
    assert.equal(label.textContent, 'NVIDIA GeForce RTX 3060 Laptop GPU');
    assert.equal(findByClass(root, 'gpu-fold').inert, true);

    await sleep(0);
    assert.equal(badge.state, 'live');
    assert.equal(root.dataset.state, 'live');
    assert.equal(
      findByClass(root, 'gpu-metric-value').textContent,
      '2.3 GB / 6.0 GB',
    );
    const sparks = findAllByClass(root, 'gpu-spark-line');
    assert.equal(sparks.length, 4);
    for (const line of sparks) assert.match(line.getAttribute('d'), /^M2\.00 /);
    const specs = findAllByClass(root, 'gpu-spec-value').map(
      (n) => n.textContent,
    );
    assert.ok(specs.includes('621.24'));
    assert.ok(specs.includes('450 / 2100 MHz'));
    assert.ok(specs.includes('95.0 W'), 'power.limit N/A 时展示 max_limit');
    assert.ok(specs.includes('Gen 2 ×8'));
    assert.ok(specs.includes('6.0 GB'));
    assert.equal(
      findByClass(root, 'gpu-updated').textContent.startsWith('更新时间 '),
      true,
    );

    // 悬停展开：切到 open、解除 inert、立即拉取并切到 1s 级轮询。
    const beforeHoverFetch = fetchCount;
    emit(root, 'pointerenter', { pointerType: 'mouse' });
    assert.equal(root.dataset.expanded, 'true');
    assert.equal(root.getAttribute('aria-expanded'), 'true');
    assert.equal(findByClass(root, 'gpu-fold').inert, false);
    await sleep(45);
    assert.ok(fetchCount >= beforeHoverFetch + 2, '展开后高频轮询');

    // 移出 260ms 后收回迷你态。
    emit(root, 'pointerleave', { pointerType: 'mouse' });
    assert.equal(root.dataset.expanded, 'true', '260ms 宽限内保持展开');
    await sleep(290);
    assert.equal(root.dataset.expanded, 'false');
    assert.equal(root.getAttribute('aria-expanded'), 'false');
    assert.equal(findByClass(root, 'gpu-fold').inert, true);

    // 键盘可达：focus 展开，Enter 开合，Escape 收起。
    emit(root, 'focus');
    assert.equal(root.dataset.expanded, 'true');
    emit(root, 'keydown', { key: 'Enter', preventDefault() {} });
    assert.equal(root.dataset.expanded, 'false');
    emit(root, 'keydown', { key: ' ', preventDefault() {} });
    assert.equal(root.dataset.expanded, 'true');
    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(root.dataset.expanded, 'false');

    countBeforeDispose = fetchCount;
  } finally {
    badge.dispose();
  }
  assert.equal(root.parent, null);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
  await sleep(80);
  assert.equal(fetchCount, countBeforeDispose, '销毁后不再轮询');
});

test('gpuBadge: 无 NVIDIA 遥测 / 请求失败显示降级卡，已有历史时保留曲线', async () => {
  const { doc, win, host } = createFakeEnv();
  let offline;
  try {
    offline = createGpuBadge({
      host,
      t,
      gpuLabel: 'Intel UHD Graphics',
      doc,
      win,
      fetchImpl: async () =>
        jsonResponse({
          ok: true,
          available: false,
          gpu: null,
          error: 'unavailable',
        }),
      pollOpenMs: 1000,
      pollIdleMs: 4000,
    });
    await sleep(0);
    assert.equal(offline.state, 'offline');
    assert.equal(offline.element.dataset.state, 'offline');
    assert.equal(findByClass(offline.element, 'gpu-live').hidden, true);
    assert.equal(findByClass(offline.element, 'gpu-fallback').hidden, false);
    assert.equal(
      findByClass(offline.element, 'gpu-fallback-title').textContent,
      '实时 GPU 遥测不可用',
    );
    assert.match(
      findByClass(offline.element, 'gpu-fallback-text').textContent,
      /nvidia-smi/,
    );
    assert.equal(
      findByClass(offline.element, 'gpu-name').textContent,
      'Intel UHD Graphics',
    );
  } finally {
    offline?.dispose();
  }

  let mode = 'ok';
  const flaky = createGpuBadge({
    host,
    t,
    gpuLabel: 'NVIDIA GeForce RTX 3060 Laptop GPU',
    doc,
    win,
    fetchImpl: async () => {
      if (mode === 'throw') throw new Error('network-down');
      return jsonResponse(makePayload({ timestamp: Date.now() }));
    },
    pollOpenMs: 10,
    pollIdleMs: 20,
  });
  try {
    await sleep(0);
    assert.equal(flaky.state, 'live');
    mode = 'throw';
    flaky.expand();
    await sleep(35);
    assert.equal(flaky.state, 'stale');
    assert.equal(
      findByClass(flaky.element, 'gpu-live').hidden,
      false,
      '保留最后一次曲线',
    );
    assert.equal(findByClass(flaky.element, 'gpu-fallback').hidden, true);
    assert.equal(
      findByClass(flaky.element, 'gpu-status-text').textContent,
      '遥测读取失败',
    );
  } finally {
    flaky.dispose();
  }
});

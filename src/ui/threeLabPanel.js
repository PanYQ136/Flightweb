/**
 * 3D 实验室面板（FlightWeb × three.js 六场景统一入口）。
 *
 * - 入口由 #map-tools 的 3D 按钮触发；打开后作为模态实验室占满安全区，关闭即释放
 *   当前 WebGL 舞台（同页最多一个活跃 three context）。
 * - 六场景标签：机场 3D / 航迹 3D / 天气 3D / 展厅 / 姿态 / 尾迹；每个场景的 three
 *   舞台经 bridge.js 动态 import，主包与 boot UI 不包含 three。
 * - 所有数据来源（LIVE / DEMO / 估算）在视口内徽标与信息栏显式标注，不伪造实测。
 */
import {
  EXPORT_PRESETS,
  GALLERY_PRESETS,
} from '../three/gallery3d/galleryModel.js';
import { loadGallery3dStage } from '../three/gallery3d/bridge.js';
import { makeDemoGround } from '../three/airport3d/airportLayout.js';
import { loadAirport3dStage } from '../three/airport3d/bridge.js';
import {
  VERTICAL_SCALES,
  analyzeTrack,
  makeDemoTrack,
} from '../three/track3d/trackAnalysis.js';
import { loadTrack3dStage } from '../three/track3d/bridge.js';
import { loadWeather3dStage } from '../three/weather3d/bridge.js';
import { loadAttitude3dStage } from '../three/attitude3d/bridge.js';
import { loadParticles3dStage } from '../three/particles3d/bridge.js';

const TABS = [
  { id: 'airport', label: '机场 3D', glyph: '✈' },
  { id: 'track', label: '航迹 3D', glyph: '↗' },
  { id: 'weather', label: '天气 3D', glyph: '◎' },
  { id: 'gallery', label: '展厅', glyph: '◈' },
  { id: 'attitude', label: '姿态', glyph: '⌖' },
  { id: 'particles', label: '尾迹', glyph: '≋' },
];

const AIRPORTS = [
  { icao: 'ZBAA', label: 'ZBAA · 北京首都' },
  { icao: 'ZSSS', label: 'ZSSS · 上海虹桥' },
];
const WEATHER_LAYER_LABELS = [
  ['wind', '风场箭头'],
  ['cloud', '云顶 / 眼墙'],
  ['shear', '风切变层'],
];

function fmtNum(value, digits = 0) {
  return Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : '—';
}

function fmtTimeUtc(tSec) {
  if (!Number.isFinite(Number(tSec))) return '—';
  try {
    return new Date(Number(tSec) * 1000).toISOString().slice(11, 19);
  } catch {
    return '—';
  }
}

/**
 * @param {{doc?: Document, reducedMotion?: boolean, onOpenChange?: (open: boolean)=>void}} [options]
 */
export function createThreeLabPanel(options = {}) {
  const doc = options.doc || globalThis.document;
  const win = doc.defaultView || globalThis;
  const onOpenChange = options.onOpenChange;
  const prefersReduced = () =>
    options.reducedMotion === true ||
    win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

  const mk = (tag, className, text) => {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  };

  // ── DOM 骨架 ─────────────────────────────────────────────────────
  const backdrop = mk('div', 'tl-backdrop');
  backdrop.id = 'three-lab-backdrop';
  backdrop.hidden = true;
  const panel = mk('section', 'tl-panel');
  panel.id = 'three-lab-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'three-lab-title');

  const head = mk('header', 'tl-head');
  const titleWrap = mk('div', 'tl-title-wrap');
  const title = mk('h2', 'tl-title', '3D 实验室');
  title.id = 'three-lab-title';
  const subtitle = mk(
    'span',
    'tl-subtitle',
    'three.js 局部舞台 · 主地图仍由 Cesium 承担',
  );
  titleWrap.append(title, subtitle);
  const closeBtn = mk('button', 'tl-close', '×');
  closeBtn.type = 'button';
  closeBtn.id = 'three-lab-close';
  closeBtn.setAttribute('aria-label', '关闭 3D 实验室');
  head.append(titleWrap, closeBtn);

  const tablist = mk('div', 'tl-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', '3D 实验室场景');
  const tabButtons = new Map();
  for (const tab of TABS) {
    const btn = mk('button', 'tl-tab');
    btn.type = 'button';
    btn.id = `tl-tab-${tab.id}`;
    btn.dataset.scene = tab.id;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', 'false');
    btn.setAttribute('aria-controls', 'three-lab-body');
    const icon = mk('span', 'tl-tab-glyph', tab.glyph);
    icon.setAttribute('aria-hidden', 'true');
    const text = mk('span', 'tl-tab-label', tab.label);
    btn.append(icon, text);
    tabButtons.set(tab.id, btn);
    tablist.appendChild(btn);
  }

  const body = mk('div', 'tl-body');
  body.id = 'three-lab-body';
  const stageWrap = mk('div', 'tl-stage-wrap');
  const stageHost = mk('div', 'tl-stage');
  stageHost.id = 'three-lab-stage';
  const badge = mk('div', 'tl-badge');
  badge.id = 'three-lab-badge';
  badge.hidden = true;
  const empty = mk('div', 'tl-empty');
  empty.id = 'three-lab-empty';
  empty.hidden = true;
  stageWrap.append(stageHost, badge, empty);

  const controls = mk('div', 'tl-controls');
  controls.id = 'three-lab-controls';
  const info = mk('div', 'tl-info');
  info.id = 'three-lab-info';
  info.setAttribute('aria-live', 'polite');
  body.append(stageWrap, controls, info);
  panel.append(head, tablist, body);

  doc.body.append(backdrop, panel);

  // ── 状态 ─────────────────────────────────────────────────────────
  let open = false;
  let activeScene = '';
  let stage = null;
  let token = 0;
  let cleanups = [];
  let sceneHooks = {};
  let debugState = {
    scene: '',
    status: 'idle',
    events: [],
    error: null,
    lastMetrics: null,
    lastExport: null,
  };
  let airportLoader = null;

  const stale = (seq, localSeq) =>
    seq !== token ||
    !open ||
    !stage ||
    (localSeq !== undefined && localSeq !== airportLoader?.seq);

  function setBadge(text, source = 'neutral') {
    if (!text) {
      badge.hidden = true;
      badge.textContent = '';
      return;
    }
    badge.hidden = false;
    badge.dataset.source = source;
    badge.textContent = text;
  }

  function setEmpty(show, text = '') {
    empty.hidden = !show;
    empty.textContent = show ? text : '';
    if (show) empty.removeAttribute('hidden');
  }

  function setInfo(text) {
    info.textContent = text || '';
  }

  function updateTabs() {
    for (const [id, btn] of tabButtons) {
      const on = id === activeScene;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
    }
  }

  function clearControls() {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    cleanups = [];
    controls.replaceChildren();
  }

  function disposeStage() {
    sceneHooks = {};
    airportLoader = null;
    const current = stage;
    stage = null;
    if (current) {
      try {
        current.pause?.();
      } catch {
        /* ignore */
      }
      try {
        current.dispose?.();
      } catch {
        /* ignore */
      }
    }
    clearControls();
    stageHost.replaceChildren();
  }

  function fieldRow(labelText, controlEl, valueEl = null) {
    const row = mk('label', 'tl-field');
    const lab = mk('span', 'tl-field-label', labelText);
    row.append(lab, controlEl);
    if (valueEl) row.append(valueEl);
    return row;
  }

  function makeButton(text, className = 'tl-btn') {
    const b = mk('button', className, text);
    b.type = 'button';
    return b;
  }

  function makeRange({
    label,
    min,
    max,
    step,
    value,
    format = (v) => String(v),
    onInput,
    id,
  }) {
    const wrap = mk('div', 'tl-slider');
    const top = mk('div', 'tl-slider-top');
    const lab = mk('span', 'tl-field-label', label);
    const out = mk('span', 'tl-slider-value', format(value));
    top.append(lab, out);
    const input = doc.createElement('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    input.className = 'tl-range';
    input.id = id || '';
    input.setAttribute('aria-label', label);
    input.addEventListener('input', () => {
      const v = Number(input.value);
      out.textContent = format(v);
      onInput?.(v);
    });
    wrap.append(top, input);
    return { wrap, input, out };
  }

  // ── 各场景初始化 ─────────────────────────────────────────────────

  function initAirport(seq) {
    setBadge('正在加载机场数据…', 'neutral');
    setEmpty(true, '正在请求 /api/airport/ground…');
    let currentIcao = 'ZBAA';
    let localSeq = 0;

    async function loadAirport(icao) {
      if (!stage || seq !== token) return;
      currentIcao = String(icao || 'ZBAA').toUpperCase();
      const my = (localSeq += 1);
      airportLoader = { seq: my };
      setBadge('正在加载机场数据…', 'neutral');
      setEmpty(true, `正在请求 ${currentIcao} 地面数据…`);
      let ground = null;
      let wind = null;
      let source = 'live';
      let notice = '';
      try {
        const res = await fetch(
          `/api/airport/ground?icao=${encodeURIComponent(currentIcao)}`,
          { signal: AbortSignal.timeout(8000) },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const hasRunways =
          Array.isArray(json?.runways) && json.runways.length > 0;
        const hasPavements =
          Array.isArray(json?.pavements) && json.pavements.length > 0;
        if (!hasRunways && !hasPavements) throw new Error('empty ground');
        ground = json;
        source = 'live';
      } catch (error) {
        ground = makeDemoGround(currentIcao);
        source = 'demo';
        wind = {
          fromDeg: currentIcao === 'ZSSS' ? 150 : 320,
          speedKt: currentIcao === 'ZSSS' ? 9 : 12,
        };
        notice = `接口不可用（${String(error?.message || error)}），使用内置 DEMO 示意数据`;
      }
      if (source === 'live') {
        try {
          const mres = await fetch(
            `/api/metar?icao=${encodeURIComponent(currentIcao)}`,
            { signal: AbortSignal.timeout(6000) },
          );
          if (mres.ok) {
            const mj = await mres.json();
            const m = mj?.metar;
            if (
              m &&
              Number.isFinite(Number(m.windDirDeg)) &&
              Number.isFinite(Number(m.windSpeedKt))
            ) {
              wind = {
                fromDeg: Number(m.windDirDeg),
                speedKt: Number(m.windSpeedKt),
              };
            }
          }
        } catch {
          /* 风数据缺失就不画箭头 */
        }
      }
      if (stale(seq, my) || !stage) return;
      let stats = null;
      try {
        stats = stage.setData({ ground, wind, source, notice });
      } catch (error) {
        if (debugState) {
          debugState.error = String(error?.stack || error?.message || error);
        }
        setEmpty(true, `3D 数据解析失败：${String(error?.message || error)}`);
        setBadge('解析失败', 'demo');
        return;
      }
      debugState.airport = { icao: currentIcao, source, notice };
      if (stats && stats.state === 'ready') {
        setEmpty(false);
        setBadge(
          source === 'live'
            ? 'LIVE 机场地面数据'
            : 'DEMO 示意数据 · 接口不可用',
          source === 'live' ? 'live' : 'demo',
        );
        const parts = [`${stats.runways} 条跑道`, `${stats.pavements} 块铺装`];
        if (stats.wind) {
          parts.push(
            `风 ${Math.round(stats.wind.fromDeg)}° / ${Math.round(stats.wind.speedKt)} kt`,
          );
        }
        if (notice) parts.push(notice);
        setInfo(parts.join(' · '));
      } else {
        setEmpty(true, stats?.notice || '该机场暂无可用地面数据');
        setBadge('无可用地面数据', 'demo');
        setInfo('未绘制任何跑道/铺装，未用猜造数据填充');
      }
    }
    airportLoader = { seq: 0 };
    sceneHooks.airport = { load: loadAirport };

    const row = mk('div', 'tl-row');
    const select = doc.createElement('select');
    select.id = 'tl-airport-select';
    select.className = 'tl-select';
    select.setAttribute('aria-label', '选择机场');
    for (const a of AIRPORTS) {
      const opt = doc.createElement('option');
      opt.value = a.icao;
      opt.textContent = a.label;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => void loadAirport(select.value));
    const reload = makeButton('重新加载');
    reload.id = 'tl-airport-reload';
    reload.addEventListener('click', () => void loadAirport(currentIcao));
    row.append(fieldRow('机场', select), reload);
    const note = mk(
      'p',
      'tl-note',
      '数据：/api/airport/ground 真实跑道/铺装；接口不可用时退回 DEMO 并明确标注。风向为来向，箭头指向去向（来向 +180°）。',
    );
    controls.append(row, note);
    void loadAirport(currentIcao);
  }

  function initTrack(seq) {
    const raw = makeDemoTrack();
    const base = analyzeTrack(raw, { verticalScale: 3 });
    if (base.empty || !base.points.length) {
      setEmpty(true, '轨迹点不足，无法绘制 3D 剖面');
      setBadge('无轨迹数据', 'demo');
      return;
    }
    const startT = base.points[0].t;
    const endT = base.points[base.points.length - 1].t;
    let cursorT = startT + (endT - startT) * 0.55;
    const scale = { value: 3 };
    stage.setData(raw, { verticalScale: 3, cursorT });
    setEmpty(false);
    setBadge('DEMO 进近轨迹 · 36 点', 'demo');

    const phaseLabel = (phase) =>
      phase === 'climb' ? '爬升' : phase === 'descent' ? '下降' : '平飞';

    function refreshInfo() {
      const s = stage.getStats();
      const c = s.cursor;
      if (!c) {
        setInfo(`垂直 ×${s.verticalScale} · 点数 ${s.pointCount}`);
        return;
      }
      const phase = phaseLabel(c.phase);
      setInfo(
        `UTC ${fmtTimeUtc(c.t)} · 高度 ${Math.round(c.altM)} m · VS ${c.vsFpm >= 0 ? '+' : ''}${Math.round(c.vsFpm)} fpm · ${phase} · 垂直 ×${s.verticalScale}（读数为真实高度）`,
      );
    }

    function setScale(next) {
      if (!VERTICAL_SCALES.includes(next)) return;
      scale.value = next;
      stage.setVerticalScale(next);
      stage.setCursor(cursorT);
      for (const b of scaleButtons) {
        const on = Number(b.dataset.scale) === next;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
      }
      refreshInfo();
    }

    const scaleButtons = [];
    const scaleRow = mk('div', 'tl-row');
    const scaleLabel = mk('span', 'tl-field-label', '垂直放大');
    scaleRow.appendChild(scaleLabel);
    for (const v of VERTICAL_SCALES) {
      const b = makeButton(`×${v}`, 'tl-seg');
      b.dataset.scale = String(v);
      b.setAttribute('aria-pressed', String(v === 3));
      if (v === 3) b.classList.add('is-active');
      b.addEventListener('click', () => setScale(v));
      scaleButtons.push(b);
      scaleRow.appendChild(b);
    }
    const slider = makeRange({
      label: '时间游标',
      min: 0,
      max: 1000,
      step: 1,
      value: 550,
      id: 'tl-track-cursor',
      format: (v) =>
        `${((v / 1000) * 100).toFixed(0)}% · ${fmtTimeUtc(startT + ((endT - startT) * v) / 1000)}`,
      onInput: (v) => {
        cursorT = startT + ((endT - startT) * v) / 1000;
        stage.setCursor(cursorT);
        refreshInfo();
      },
    });
    const legend = mk(
      'p',
      'tl-note',
      '颜色：橙=爬升 · 青=平飞 · 蓝=下降；落线每约 16 点一根；垂直放大只影响显示。',
    );
    controls.append(scaleRow, slider.wrap, legend);
    sceneHooks.track = {
      setVerticalScale: (v) => setScale(Number(v)),
      setCursor: (t) => {
        cursorT = Number(t);
        stage?.setCursor(cursorT);
        const frac =
          endT > startT ? ((cursorT - startT) / (endT - startT)) * 1000 : 0;
        slider.input.value = String(Math.round(frac));
        slider.out.textContent = `${((frac / 1000) * 100).toFixed(0)}% · ${fmtTimeUtc(cursorT)}`;
        refreshInfo();
      },
    };
    refreshInfo();
    void seq;
  }

  function initWeather(seq) {
    let layerState = { wind: true, cloud: true, shear: true };
    setBadge('DEMO 参数化 · 非官方预报', 'demo');
    setEmpty(false);
    const layerButtons = new Map();

    function refreshInfo() {
      if (!stage) return;
      const s = stage.getStats();
      const deep = s.shear?.deep;
      setInfo(
        `云团 ${s.puffCount} · 云顶 ${fmtNum(s.maxCloudTopKm, 1)} km（示意） · 风矢量 ${s.windCount} · 深分层切变 ${deep ? fmtNum(deep.ktPer1000ft, 2) + ' kt/1000ft' : '—'}（DEMO） · 垂直放大 ×${s.verticalExaggeration}`,
      );
    }
    function setLayer(key, on) {
      if (!key) return;
      layerState = { ...layerState, [key]: Boolean(on) };
      stage?.setLayers(layerState);
      const b = layerButtons.get(key);
      if (b) {
        b.classList.toggle('is-active', layerState[key]);
        b.setAttribute('aria-pressed', String(layerState[key]));
      }
      refreshInfo();
    }
    const row = mk('div', 'tl-row');
    row.append(mk('span', 'tl-field-label', '显示层'));
    for (const [key, label] of WEATHER_LAYER_LABELS) {
      const b = makeButton(label, 'tl-seg');
      b.dataset.layer = key;
      b.setAttribute('aria-pressed', 'true');
      b.classList.add('is-active');
      b.addEventListener('click', () => setLayer(key, !layerState[key]));
      layerButtons.set(key, b);
      row.appendChild(b);
    }
    const note = mk(
      'p',
      'tl-note',
      'Holland 涡旋 + 亮温→云顶高度 + 三层风切变均为 DEMO 参数化示意。当前 /api/typhoon 只归一 name/lat/lon/category，GFS 仅 10 m 风、Open-Meteo 仅地面变量，缺少真实三维结构/多层风切变字段，因此不标 LIVE。',
    );
    controls.append(row, note);
    refreshInfo();
    sceneHooks.weather = {
      setLayers: (next) => {
        for (const [k, v] of Object.entries(next || {})) setLayer(k, v);
      },
    };
    void seq;
  }

  function initGallery(seq) {
    let presetId = GALLERY_PRESETS[0].id;
    let presetSeq = 0;
    let poseState = { gear: 1, flaps: 0.35 };
    let presetSelect = null;
    let gearSlider = null;
    let flapsSlider = null;
    let metricsEl = null;

    function poseText() {
      return `起落架 ${Math.round(poseState.gear * 100)}% · 襟翼 ${Math.round(poseState.flaps * 100)}%`;
    }
    function metricsText(m) {
      if (!m) return '尚未测量';
      if (m.metrics) {
        const mm = m.metrics;
        return `导出 ${m.width}×${m.height} · ${(m.bytes / 1024).toFixed(0)} KB · coverage ${(mm.coverage * 100).toFixed(1)}% · 质心偏 ${mm.centroidOffsetPct.toFixed(1)}% · 灰度σ ${mm.luminanceStd.toFixed(1)} · 色数 ${mm.colors} · 留白 ${mm.marginMinPct.toFixed(1)}% · ${m.ok ? 'PASS' : 'FAIL: ' + m.failures.join('; ')}`;
      }
      return `coverage ${(m.coverage * 100).toFixed(1)}% · 质心偏 ${m.centroidOffsetPct.toFixed(1)}% · 灰度σ ${m.luminanceStd.toFixed(1)} · 色数 ${m.colors} · 留白 ${m.marginMinPct.toFixed(1)}% · dHash ${m.dHash} · ${m.ok ? 'PASS' : 'FAIL: ' + m.failures.join('; ')}`;
    }
    function updatePoseLabels() {
      if (gearSlider)
        gearSlider.out.textContent = `${Math.round(poseState.gear * 100)}%`;
      if (flapsSlider)
        flapsSlider.out.textContent = `${Math.round(poseState.flaps * 100)}%`;
    }

    async function loadPreset(id) {
      const my = (presetSeq += 1);
      presetId = GALLERY_PRESETS.some((p) => p.id === id)
        ? id
        : GALLERY_PRESETS[0].id;
      if (presetSelect) presetSelect.value = presetId;
      setBadge('正在加载机型…', 'neutral');
      setEmpty(true, '正在加载 GLB 与 FSLTL 姿态表…');
      setInfo('');
      if (metricsEl) metricsEl.textContent = '尚未测量';
      let result = null;
      try {
        result = await stage.setPreset(presetId);
      } catch (error) {
        result = null;
        debugState.error = String(error?.message || error);
      }
      if (my !== presetSeq || seq !== token || !stage) return null;
      if (!result) {
        const err = stage.getStats().error || debugState.error || '未知错误';
        setEmpty(true, `模型加载失败：${err}`);
        setBadge('模型加载失败', 'demo');
        setInfo('');
        return null;
      }
      stage.setPose(poseState);
      updatePoseLabels();
      setEmpty(false);
      setBadge(
        result.fallbackUsed
          ? '底模回退加载（原资产失败）'
          : `${result.preset.sourceLabel} · ${result.preset.label}`,
        result.fallbackUsed ? 'demo' : 'live',
      );
      const s = stage.getStats();
      const sum = s.summary || {};
      const pose = s.pose || {};
      setInfo(
        `三角面 ${Math.round(sum.triangles || 0)} · 节点 ${sum.nodeCount || 0} · 姿态通道 ${pose.anims || 0}（写入 ${pose.applied || 0}/${pose.total || 0}${pose.missing ? `，缺失 ${pose.missing}` : ''}） · ${poseText()}`,
      );
      return result;
    }

    async function runMeasure() {
      if (!stage || seq !== token) return null;
      setInfo('正在计算画面指标…');
      try {
        const m = await stage.measure({ width: 640, height: 360 });
        debugState.lastMetrics = m;
        metricsEl.textContent = metricsText(m);
        setInfo(`指标已更新：${m.ok ? 'PASS' : 'FAIL'}`);
        return m;
      } catch (error) {
        const msg = String(error?.message || error);
        setInfo(`指标计算失败：${msg}`);
        metricsEl.textContent = `指标失败：${msg}`;
        return null;
      }
    }

    async function runExport(exportId, { download = false } = {}) {
      if (!stage || seq !== token) return null;
      setInfo(`正在导出 ${exportId}…`);
      try {
        const res = await stage.exportImage(exportId, { download });
        debugState.lastExport = res;
        debugState.lastMetrics = res.metrics;
        metricsEl.textContent = metricsText(res);
        setInfo(
          `导出完成：${res.width}×${res.height} · ${(res.bytes / 1024).toFixed(0)} KB · ${res.ok ? 'PASS' : 'FAIL'}`,
        );
        return res;
      } catch (error) {
        const msg = String(error?.message || error);
        setInfo(`导出失败：${msg}`);
        metricsEl.textContent = `导出失败：${msg}`;
        return null;
      }
    }

    const row1 = mk('div', 'tl-row');
    presetSelect = doc.createElement('select');
    presetSelect.id = 'tl-gallery-preset';
    presetSelect.className = 'tl-select';
    presetSelect.setAttribute('aria-label', '选择机型/涂装');
    for (const p of GALLERY_PRESETS) {
      const opt = doc.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      presetSelect.appendChild(opt);
    }
    presetSelect.addEventListener(
      'change',
      () => void loadPreset(presetSelect.value),
    );
    row1.appendChild(fieldRow('机型 / 涂装', presetSelect));

    gearSlider = makeRange({
      label: '起落架',
      min: 0,
      max: 1,
      step: 0.01,
      value: poseState.gear,
      id: 'tl-gallery-gear',
      format: (v) => `${Math.round(v * 100)}%`,
      onInput: (v) => {
        poseState = { ...poseState, gear: v };
        stage?.setPose(poseState);
        setInfo(poseText());
      },
    });
    flapsSlider = makeRange({
      label: '襟翼',
      min: 0,
      max: 1,
      step: 0.01,
      value: poseState.flaps,
      id: 'tl-gallery-flaps',
      format: (v) => `${Math.round(v * 100)}%`,
      onInput: (v) => {
        poseState = { ...poseState, flaps: v };
        stage?.setPose(poseState);
        setInfo(poseText());
      },
    });
    const sliders = mk('div', 'tl-grid-2');
    sliders.append(gearSlider.wrap, flapsSlider.wrap);

    const actions = mk('div', 'tl-row');
    const measureBtn = makeButton('测指标');
    measureBtn.id = 'tl-gallery-measure';
    measureBtn.addEventListener('click', () => void runMeasure());
    actions.appendChild(measureBtn);
    for (const ep of EXPORT_PRESETS) {
      const b = makeButton(`导出 ${ep.label}`);
      b.dataset.export = ep.id;
      b.addEventListener(
        'click',
        () => void runExport(ep.id, { download: true }),
      );
      actions.appendChild(b);
    }
    metricsEl = mk('div', 'tl-metrics', '尚未测量');
    metricsEl.id = 'tl-gallery-metrics';
    const note = mk(
      'p',
      'tl-note',
      'F=35° · 出图留边 1.22（预览 1.15）· 导出像素比固定 1 · 1200×675（16:9）与 1080×1350（4:5）。',
    );
    controls.append(row1, sliders, actions, metricsEl, note);
    sceneHooks.gallery = {
      setPreset: (id) => loadPreset(id),
      measure: () => runMeasure(),
      exportImage: (id, opts) => runExport(id, opts || {}),
    };
    void loadPreset(presetId);
  }

  function initAttitude(seq) {
    const attState = {
      mode: 'reported',
      pitchDeg: 0,
      bankDeg: 0,
      headingDeg: 90,
      vsMps: 0,
      gsMps: 70,
      turnRateDegPerSec: 3,
    };
    setEmpty(false);
    const modeRow = mk('div', 'tl-row');
    const modeLabel = mk('span', 'tl-field-label', '模式');
    modeRow.appendChild(modeLabel);
    const modeButtons = new Map();
    for (const [id, text] of [
      ['reported', '注入姿态（测试）'],
      ['track', '轨迹估算'],
    ]) {
      const b = makeButton(text, 'tl-seg');
      b.dataset.mode = id;
      b.addEventListener('click', () => setMode(id));
      modeButtons.set(id, b);
      modeRow.appendChild(b);
    }
    const fieldsHost = mk('div', 'tl-fields');
    const note = mk('p', 'tl-note');

    function syncInfo() {
      if (!stage) return;
      const s = stage.getStats();
      const a = s.attitude;
      if (!a) return;
      const parts = [
        `HDG ${String(Math.round(a.headingDeg) % 360).padStart(3, '0')}°`,
        `VS ${a.vsFpm >= 0 ? '+' : ''}${Math.round(a.vsFpm)} fpm`,
        `FPA ${a.fpaDeg.toFixed(1)}°`,
      ];
      if (a.reported) {
        parts.push(
          `PITCH ${a.pitchDeg >= 0 ? '+' : ''}${a.pitchDeg.toFixed(0)}°`,
        );
        parts.push(`BANK ${a.bankDeg >= 0 ? '+' : ''}${a.bankDeg.toFixed(0)}°`);
      } else {
        parts.push(`估算坡度 ${a.bankDeg.toFixed(1)}°`);
        parts.push('轨迹模式（无实测俯仰/坡度）');
      }
      setInfo(parts.join(' · '));
    }
    function push() {
      if (!stage) return;
      stage.setAttitude(attState);
      syncInfo();
    }
    function setMode(mode) {
      attState.mode = mode === 'track' ? 'track' : 'reported';
      for (const [id, b] of modeButtons) {
        const on = id === attState.mode;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
      }
      if (attState.mode === 'track') {
        setBadge('轨迹模式 · 估算（无实测俯仰/坡度）', 'demo');
      } else {
        setBadge('DEMO 注入姿态（实时 ADS-B 无俯仰/坡度）', 'demo');
      }
      renderFields();
      push();
    }
    function renderFields() {
      fieldsHost.replaceChildren();
      const emit = (key, v) => {
        attState[key] = v;
        push();
      };
      if (attState.mode === 'reported') {
        for (const def of [
          ['pitchDeg', '俯仰 θ', -20, 20, 1, '°'],
          ['bankDeg', '坡度 φ', -45, 45, 1, '°'],
          ['headingDeg', '航向 ψ', 0, 359, 1, '°'],
          ['vsMps', '垂直速率', -8, 8, 0.5, ' m/s'],
        ]) {
          const [key, label, min, max, step, unit] = def;
          const r = makeRange({
            label,
            min,
            max,
            step,
            value: attState[key],
            format: (v) =>
              `${Number(v) >= 0 && key !== 'headingDeg' ? '+' : ''}${Number(v).toFixed(step < 1 ? 1 : 0)}${unit}`,
            onInput: (v) => emit(key, v),
          });
          fieldsHost.appendChild(r.wrap);
        }
        const presetsRow = mk('div', 'tl-row');
        const presets = [
          ['平飞', { pitchDeg: 0, bankDeg: 0, vsMps: 0 }],
          ['抬头 +10°', { pitchDeg: 10, bankDeg: 0, headingDeg: 90, vsMps: 2 }],
          ['右坡 30°', { pitchDeg: 0, bankDeg: 30, headingDeg: 90, vsMps: 0 }],
          [
            '跨航向 350→10',
            { pitchDeg: 0, bankDeg: 0, headingDeg: 5, vsMps: 0 },
          ],
        ];
        for (const [label, patch] of presets) {
          const b = makeButton(label, 'tl-btn tl-btn-small');
          b.addEventListener('click', () => {
            Object.assign(attState, patch);
            renderFields();
            push();
          });
          presetsRow.appendChild(b);
        }
        fieldsHost.appendChild(presetsRow);
        note.textContent =
          '注入姿态仅用于演示地平仪几何：实时 ADS-B 没有 pitch/roll，真实航班请使用「轨迹估算」模式。';
      } else {
        for (const def of [
          ['headingDeg', '航向 ψ', 0, 359, 1, '°'],
          ['vsMps', '垂直速率', -8, 8, 0.5, ' m/s'],
          ['gsMps', '地速', 40, 120, 1, ' m/s'],
          ['turnRateDegPerSec', '转弯率 ω', 0, 5, 0.1, '°/s'],
        ]) {
          const [key, label, min, max, step, unit] = def;
          const r = makeRange({
            label,
            min,
            max,
            step,
            value: attState[key],
            format: (v) => `${Number(v).toFixed(step < 1 ? 1 : 0)}${unit}`,
            onInput: (v) => emit(key, v),
          });
          fieldsHost.appendChild(r.wrap);
        }
        note.textContent =
          '轨迹模式只显示航向带、升降率、轨迹角与估算坡度（atan(gs·ω/g)），不显示实测俯仰/坡度地平仪。';
      }
    }

    controls.append(modeRow, fieldsHost, note);
    sceneHooks.attitude = {
      setAttitude: (next) => {
        Object.assign(attState, next || {});
        if (next?.mode) {
          setMode(attState.mode);
          return stage?.getStats();
        }
        renderFields();
        push();
        return stage?.getStats();
      },
    };
    setMode('reported');
    void seq;
  }

  function initParticles(seq) {
    const reduced = stage.getStats().reducedMotion === true;
    setBadge('DEMO 尾迹 / 气流示意（非尾流间隔计算）', 'demo');
    setEmpty(false);
    const playBtn = makeButton('暂停');
    playBtn.id = 'tl-particles-play';
    const resetBtn = makeButton('重置并播放');
    resetBtn.id = 'tl-particles-reset';
    const freeze2 = makeButton('定格 2 s');
    freeze2.id = 'tl-particles-freeze2';
    const freeze5 = makeButton('定格 5 s');
    freeze5.id = 'tl-particles-freeze5';

    function refreshInfo() {
      if (!stage) return;
      const s = stage.getStats();
      const running = s.running === true;
      playBtn.textContent = reduced
        ? '减弱动态：静态'
        : running
          ? '暂停'
          : '播放';
      playBtn.setAttribute('aria-pressed', String(running));
      playBtn.disabled = reduced;
      setInfo(
        `粒子池 ${s.capacity} · 存活 ${s.activeCount} · 期望(2s ${s.expectedActive?.at2s ?? '—'} / 5s ${s.expectedActive?.at5s ?? '—'} / 稳态 ${s.expectedActive?.steady ?? '—'}) · 寿命 ${s.maxLifeS}s · Γ ${fmtNum(s.gamma, 1)} m²/s · 下沉 ${fmtNum(s.sinkMs, 2)} m/s · 尾迹宽@5s ${fmtNum(s.widthAt5s, 2)} m · 示意后移速度 ${s.visualBackSpeedMps} m/s`,
      );
    }
    playBtn.addEventListener('click', () => {
      if (!stage) return;
      const s = stage.getStats();
      stage.setRunning(!s.running);
      refreshInfo();
    });
    resetBtn.addEventListener('click', () => {
      if (!stage) return;
      stage.reset();
      if (!reduced) stage.setRunning(true);
      refreshInfo();
    });
    for (const [btn, sec] of [
      [freeze2, 2],
      [freeze5, 5],
    ]) {
      btn.addEventListener('click', () => {
        if (!stage) return;
        stage.freezeAt(sec);
        refreshInfo();
      });
    }
    const row = mk('div', 'tl-row');
    row.append(playBtn, resetBtn, freeze2, freeze5);
    const note = mk(
      'p',
      'tl-note',
      '标准大气 + Lamb–Oseen 涡旋 + 简化凝结尾迹判据（高度 ≥8000 m 且 ≤−40°C）的 DEMO 演示；非完整 Schmidt–Appleman 模型，也不能用于尾流间隔计算。',
    );
    controls.append(row, note);
    refreshInfo();
    sceneHooks.particles = {
      setRunning: (v) => {
        stage?.setRunning(v);
        refreshInfo();
        return stage?.getStats();
      },
      freezeAt: (sec) => {
        stage?.freezeAt(sec);
        refreshInfo();
        return stage?.getStats();
      },
      reset: () => {
        stage?.reset();
        refreshInfo();
        return stage?.getStats();
      },
    };
    void seq;
  }

  async function initScene(sceneId, seq) {
    if (sceneId === 'airport') {
      initAirport(seq);
      return;
    }
    if (sceneId === 'track') {
      initTrack(seq);
      return;
    }
    if (sceneId === 'weather') {
      initWeather(seq);
      return;
    }
    if (sceneId === 'gallery') {
      initGallery(seq);
      return;
    }
    if (sceneId === 'attitude') {
      initAttitude(seq);
      return;
    }
    if (sceneId === 'particles') {
      initParticles(seq);
    }
  }

  const LOADERS = {
    airport: loadAirport3dStage,
    track: loadTrack3dStage,
    weather: loadWeather3dStage,
    gallery: loadGallery3dStage,
    attitude: loadAttitude3dStage,
    particles: loadParticles3dStage,
  };

  function onStageState(seq, stateName, detail) {
    if (seq !== token) return;
    debugState.events.push({ state: stateName, detail: detail || null });
    if (debugState.events.length > 40) debugState.events.shift();
  }

  async function switchScene(sceneId) {
    const next = TABS.some((t) => t.id === sceneId) ? sceneId : 'airport';
    if (next === activeScene && stage) return;
    activeScene = next;
    updateTabs();
    token += 1;
    const seq = token;
    disposeStage();
    setBadge('', 'neutral');
    setEmpty(true, '正在加载 3D 舞台…');
    setInfo('');
    debugState = {
      scene: next,
      status: 'loading',
      events: [],
      error: null,
      lastMetrics: null,
      lastExport: null,
    };
    const reducedMotion = prefersReduced();
    try {
      const created = await LOADERS[next]({
        container: stageHost,
        reducedMotion,
        onState: (name, detail) => onStageState(seq, name, detail),
      });
      if (seq !== token || !open) {
        try {
          created?.dispose?.();
        } catch {
          /* ignore */
        }
        return;
      }
      stage = created;
      debugState.status = 'ready';
      await initScene(next, seq);
    } catch (error) {
      if (seq !== token) return;
      debugState.status = 'error';
      debugState.error = String(error?.message || error);
      setEmpty(true, `3D 场景加载失败：${debugState.error}`);
      setBadge('加载失败', 'demo');
    }
  }

  function openPanel(scene = 'airport') {
    if (!open) {
      open = true;
      backdrop.hidden = false;
      panel.hidden = false;
      doc.body.classList.add('three-lab-open');
      try {
        doc.dispatchEvent(
          new CustomEvent('flight-dock-overlay-open', {
            detail: { id: 'three-lab' },
          }),
        );
      } catch {
        /* ignore */
      }
      onOpenChange?.(true);
    }
    const target = scene || activeScene || 'airport';
    if (target === activeScene && stage) return;
    void switchScene(target);
  }

  function closePanel() {
    if (!open) return;
    open = false;
    token += 1;
    disposeStage();
    backdrop.hidden = true;
    panel.hidden = true;
    doc.body.classList.remove('three-lab-open');
    setBadge('', 'neutral');
    debugState = {
      scene: '',
      status: 'idle',
      events: [],
      error: null,
      lastMetrics: null,
      lastExport: null,
    };
    activeScene = '';
    onOpenChange?.(false);
  }

  function toggle(scene) {
    if (open) {
      if (scene && scene !== activeScene) openPanel(scene);
      else closePanel();
      return open;
    }
    openPanel(scene || 'airport');
    return true;
  }

  function onBackdropClick() {
    closePanel();
  }
  function onCloseClick() {
    closePanel();
  }
  function onKeyDown(event) {
    if (!open || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation?.();
    event.stopPropagation();
    closePanel();
  }
  function onTabClick(event) {
    const btn = event.currentTarget;
    const id = btn?.dataset?.scene;
    if (id) void switchScene(id);
  }
  backdrop.addEventListener('click', onBackdropClick);
  closeBtn.addEventListener('click', onCloseClick);
  for (const [, btn] of tabButtons) btn.addEventListener('click', onTabClick);
  doc.addEventListener('keydown', onKeyDown, true);

  const debugApi = {
    open: (scene) => {
      openPanel(scene || 'airport');
      return true;
    },
    close: () => closePanel(),
    toggle: (scene) => toggle(scene),
    setTab: (scene) => switchScene(scene),
    get scene() {
      return activeScene;
    },
    get status() {
      return debugState.status;
    },
    getState: () => debugState,
    getStats: () =>
      stage && typeof stage.getStats === 'function' ? stage.getStats() : null,
    measure: (opts) =>
      sceneHooks.gallery?.measure
        ? sceneHooks.gallery.measure()
        : stage?.measure?.(opts) || null,
    exportImage: (id, opts) =>
      sceneHooks.gallery?.exportImage
        ? sceneHooks.gallery.exportImage(id, {
            download: false,
            ...(opts || {}),
          })
        : stage?.exportImage?.(id, { download: false, ...(opts || {}) }) ||
          null,
    setPreset: (id) =>
      sceneHooks.gallery?.setPreset
        ? sceneHooks.gallery.setPreset(id)
        : stage?.setPreset?.(id) || null,
    setPose: (pose) => {
      const res = stage?.setPose?.(pose) || null;
      setInfo(
        res?.pose
          ? `起落架 ${Math.round(res.pose.gear * 100)}% · 襟翼 ${Math.round(res.pose.flaps * 100)}%`
          : '',
      );
      return res;
    },
    setVerticalScale: (scale) => {
      const res = sceneHooks.track?.setVerticalScale
        ? sceneHooks.track.setVerticalScale(scale)
        : stage?.setVerticalScale?.(scale) || null;
      return res || (stage?.getStats?.() ?? null);
    },
    setCursor: (t) => {
      if (sceneHooks.track?.setCursor) return sceneHooks.track.setCursor(t);
      const res = stage?.setCursor?.(t) || null;
      return res || (stage?.getStats?.() ?? null);
    },
    setLayers: (layers) => {
      if (sceneHooks.weather?.setLayers) {
        sceneHooks.weather.setLayers(layers);
        return stage?.getStats?.() ?? null;
      }
      return stage?.setLayers?.(layers) || null;
    },
    setAttitude: (input) => {
      if (sceneHooks.attitude?.setAttitude) {
        sceneHooks.attitude.setAttitude(input);
        return stage?.getStats?.() ?? null;
      }
      return stage?.setAttitude?.(input) || null;
    },
    freezeAt: (seconds) => {
      if (sceneHooks.particles?.freezeAt) {
        return sceneHooks.particles.freezeAt(seconds);
      }
      return stage?.freezeAt?.(seconds) || null;
    },
    setRunning: (running) => {
      if (sceneHooks.particles?.setRunning) {
        return sceneHooks.particles.setRunning(running);
      }
      return stage?.setRunning?.(running) || null;
    },
    resetParticles: () => {
      if (sceneHooks.particles?.reset) return sceneHooks.particles.reset();
      const res = stage?.reset?.() || null;
      return res || (stage?.getStats?.() ?? null);
    },
    loadAirport: (icao) => {
      if (sceneHooks.airport?.load) {
        void sceneHooks.airport.load(icao);
        return true;
      }
      return false;
    },
  };
  globalThis.__threeLab = debugApi;

  function dispose() {
    closePanel();
    backdrop.removeEventListener('click', onBackdropClick);
    closeBtn.removeEventListener('click', onCloseClick);
    for (const [, btn] of tabButtons)
      btn.removeEventListener('click', onTabClick);
    doc.removeEventListener('keydown', onKeyDown, true);
    backdrop.remove();
    panel.remove();
    if (globalThis.__threeLab === debugApi) delete globalThis.__threeLab;
  }

  return {
    element: panel,
    open: openPanel,
    close: closePanel,
    toggle,
    dispose,
    get isOpen() {
      return open;
    },
  };
}

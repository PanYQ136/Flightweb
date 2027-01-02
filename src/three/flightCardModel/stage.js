/**
 * 详情卡 3D 机模舞台 —— 详情卡与 three.js viewer 之间的薄桥。
 *
 * 这一层刻意不静态 import three：只有详情卡的「3D 机模」块第一次被打开、
 * 调用 show() 时才动态 import('./viewer.js')，three 只在那一刻下载。
 *
 * 生命周期约定（与详情卡状态机对齐）：
 *   - show(spec) 在块打开/卡片展开时调用；同一 URL+scale 幂等（只 resume，
 *     不重复 loadModel）；换机型 URL 变化时重新加载，旧请求由 viewer 内部 token 作废。
 *   - hide() 在块收起/卡片折叠/隐藏时调用，只暂停渲染，不释放资源。
 *   - dispose() 在详情卡销毁时调用，释放几何/材质/贴图/环境/渲染器。
 *   - 任何加载失败（WebGL 不可用、GLB 404/解析失败）只进入 error 状态并通知
 *     onState，不向详情卡抛异常。
 */
import { MODEL_ASSETS } from '../../domain/modelAssets.generated.js';
import { liveryModelUrl } from '../../data/liveryRegistry.js';
import { classifyPoseAnims, flightPoseTargets } from './poses.js';

const FALLBACK_KEY = 'a320';

async function defaultLoadPoses(url) {
  const response = await fetch(url);
  if (!response || !response.ok) {
    throw new Error(`poses ${response ? response.status : 'error'}: ${url}`);
  }
  const json = await response.json();
  if (!json || typeof json !== 'object' || !json.anims) {
    throw new Error(`poses invalid: ${url}`);
  }
  return json;
}

/**
 * 详情卡 presentation model → 舞台机模规格（纯函数）。
 *
 * 只认 display model 的 photoFamily（typeModelKey 的家族键）→ MODEL_ASSETS 底模；
 * 显示比例固定 1，与 trackedModelDisplayScale「有限正数原样返回、否则 1」同口径。
 * 有同家族同航司的涂装 GLB（旧涂装体系 /models/liveries/<family>/<airline>.glb，
 * 与选中态地图机模同一份 liveryModelUrl 来源）时优先用涂装；涂装 GLB 的网格与
 * 同家族底模同源，加载失败由 stage 回退 baseUrl 底模。paintNoUv 或无 UV 家族
 * 不发涂装 URL。未知家族回退到 a320 底模，保证舞台永远有模型可看。
 *
 * @param {{photoFamily?: string|null, airlineIcao?: string|null, paintNoUv?: boolean,
 *   typeCode?: string|null, registration?: string|null, onGround?: boolean,
 *   altitudeM?: number|null, verticalRateMps?: number|null, speedKt?: number|null}|null|undefined} detail
 * @returns {{family: string, url: string, baseUrl: string, livery: boolean, scale: number,
 *   label: string, meta: {typeCode: string|null, airlineIcao: string|null, registration: string|null},
 *   pose: {onGround: boolean, altitudeM: number|null, verticalRateMps: number|null, speedKt: number|null}}}
 */
export function cardModelSpecFor(detail) {
  const requested =
    typeof detail?.photoFamily === 'string' ? detail.photoFamily : '';
  const family =
    requested && MODEL_ASSETS[requested] ? requested : FALLBACK_KEY;
  const asset = MODEL_ASSETS[family] || {
    url: '/models/a320.glb',
    label: 'Airbus A320',
  };
  const airlineIcao =
    typeof detail?.airlineIcao === 'string'
      ? detail.airlineIcao.trim().toUpperCase()
      : '';
  const liveryUrl =
    detail?.paintNoUv === true ? null : liveryModelUrl(family, airlineIcao);
  const isObj = detail && typeof detail === 'object';
  return {
    family,
    url: liveryUrl || asset.url,
    baseUrl: asset.url,
    livery: Boolean(liveryUrl),
    scale: 1,
    label: asset.label || '',
    meta: {
      typeCode:
        isObj && typeof detail.typeCode === 'string' ? detail.typeCode : null,
      airlineIcao: airlineIcao || null,
      registration:
        isObj && typeof detail.registration === 'string'
          ? detail.registration
          : null,
    },
    pose: {
      onGround: isObj && detail.onGround === true,
      altitudeM:
        isObj && Number.isFinite(detail.altitudeM) ? detail.altitudeM : null,
      verticalRateMps:
        isObj && Number.isFinite(detail.verticalRateMps)
          ? detail.verticalRateMps
          : null,
      speedKt: isObj && Number.isFinite(detail.speedKt) ? detail.speedKt : null,
    },
  };
}

/**
 * 创建挂在详情卡容器里的 3D 机模舞台。
 *
 * @param {{
 *   container: HTMLElement,
 *   reducedMotion?: boolean,
 *   autoRotate?: boolean,
 *   loadViewer?: () => Promise<{createFlightCardModelViewer: Function}>,
 *   loadFsltl?: () => Promise<{fsltlCardSpecFor: Function}>,
 *   loadPoses?: (url: string) => Promise<object>,
 *   onState?: (state: string, detail?: object) => void,
 *   onPose?: (pose: {gear: number, flaps: number, anims: number}) => void,
 * }} options
 */
export function createFlightCardModelStage(options = {}) {
  const {
    container,
    reducedMotion = false,
    autoRotate = true,
    loadViewer = () => import('./viewer.js'),
    loadFsltl = () => import('./fsltlSpec.js'),
    loadPoses = defaultLoadPoses,
    onState = null,
    onPose = null,
  } = options;

  let state = 'idle';
  let viewer = null;
  let viewerTask = null;
  let loadTask = null;
  let currentKey = '';
  let visible = false;
  let disposed = false;
  let lastSummary = null;
  let lastError = null;
  let disposeSummary = null;
  let lastCandidates = [];
  let lastPose = null;
  let lastGear = 0;
  let requestSeq = 0;
  const fsltlCache = new Map();

  function emitState(next, detail) {
    state = next;
    if (typeof onState !== 'function') return;
    try {
      onState(next, detail || {});
    } catch {
      /* 宿主回调异常不能打断舞台状态机 */
    }
  }

  function ensureViewer() {
    if (viewer) return Promise.resolve(viewer);
    if (viewerTask) return viewerTask;
    viewerTask = Promise.resolve()
      .then(() => loadViewer())
      .then((mod) => {
        if (disposed) return null;
        // 模块到货前块已收起：不创建 WebGL 上下文，等下次 show() 再来。
        if (!visible) {
          viewerTask = null;
          return null;
        }
        const factory = mod?.createFlightCardModelViewer;
        if (typeof factory !== 'function') {
          throw new Error('createFlightCardModelViewer export not found');
        }
        viewer = factory({
          container,
          autoRotate,
          reducedMotion,
          onEvent: (name, detail) => {
            if (name === 'contextlost') {
              emitState('contextlost', detail || {});
            } else if (name === 'contextrestored') {
              emitState(
                viewer && viewer.state === 'ready' ? 'ready' : 'idle',
                detail || {},
              );
            }
          },
        });
        return viewer;
      })
      .catch((error) => {
        viewerTask = null;
        lastError = error;
        emitState('error', { error });
        return null;
      });
    return viewerTask;
  }

  /** 同一 (机型, 航司, 注册号) 只解析一次 FSLTL 资产；解析失败按「无 FSLTL」缓存。 */
  function resolveFsltlSpec(spec) {
    const meta = spec?.meta;
    if (!meta || typeof meta !== 'object') return Promise.resolve(null);
    const cacheKey = [
      meta.typeCode || '',
      meta.airlineIcao || '',
      meta.registration || '',
      spec?.family || '',
    ].join('|');
    if (fsltlCache.has(cacheKey)) return fsltlCache.get(cacheKey);
    const task = Promise.resolve()
      .then(() => loadFsltl())
      .then((mod) => {
        const resolve = mod?.fsltlCardSpecFor;
        if (typeof resolve !== 'function') return null;
        const res = resolve({ ...meta, photoFamily: spec?.family || null });
        if (!res || typeof res.url !== 'string' || !res.url) return null;
        return res;
      })
      .catch(() => null);
    fsltlCache.set(cacheKey, task);
    return task;
  }

  /** 候选顺序：FSLTL（带姿态）→ 旧涂装/底模 → 同家族底模；按 URL 去重。 */
  async function buildCandidates(spec, url) {
    const candidates = [];
    const seen = new Set();
    const push = (item) => {
      if (!item || typeof item.url !== 'string' || !item.url) return;
      if (seen.has(item.url)) return;
      seen.add(item.url);
      candidates.push(item);
    };
    const fsltl = await resolveFsltlSpec(spec);
    if (fsltl) {
      push({
        url: fsltl.url,
        posesUrl: fsltl.posesUrl || null,
        textureUrl: fsltl.textureUrl || null,
        nearFamily: fsltl.nearFamily || null,
      });
    }
    push({ url, posesUrl: null, textureUrl: null, nearFamily: null });
    const baseUrl = typeof spec?.baseUrl === 'string' ? spec.baseUrl : '';
    if (baseUrl && baseUrl !== url) {
      push({
        url: baseUrl,
        posesUrl: null,
        textureUrl: null,
        nearFamily: null,
      });
    }
    return candidates;
  }

  /** 把 poses 语义组写到已 retarget 的运行时节点上（仅 FSLTL 候选有 poses）。 */
  function applyPoseTargets(instance, poseInput) {
    if (!instance || typeof instance.applyPose !== 'function') return null;
    const names =
      typeof instance.getPoseAnimNames === 'function'
        ? instance.getPoseAnimNames()
        : [];
    if (!Array.isArray(names) || names.length === 0) return null;
    const groups = classifyPoseAnims(names);
    const targets = flightPoseTargets(poseInput || null, {
      currentGear: lastGear,
    });
    lastGear = targets.gear;
    let anims = 0;
    for (const name of groups.gear) {
      instance.applyPose(name, targets.gear);
      anims += 1;
    }
    for (const name of groups.flaps) {
      instance.applyPose(name, targets.flaps);
      anims += 1;
    }
    for (const name of groups.slats) {
      instance.applyPose(name, targets.flaps);
      anims += 1;
    }
    if (anims === 0) return null;
    lastPose = { gear: targets.gear, flaps: targets.flaps, anims };
    if (typeof onPose === 'function') {
      try {
        onPose({ ...lastPose });
      } catch {
        /* 宿主回调异常不能打断姿态联动 */
      }
    }
    return lastPose;
  }

  function runLoad(key, candidates, scale, spec) {
    return ensureViewer().then(async (instance) => {
      if (disposed) return null;
      if (!instance) {
        // viewer 未能创建（模块加载失败 / 到货前已 hide）：允许下次 show 重试。
        if (currentKey === key) {
          currentKey = '';
          loadTask = null;
        }
        return null;
      }
      if (currentKey !== key) return null; // 已被更新的 show() 取代
      let lastFailure = null;
      for (let i = 0; i < candidates.length; i += 1) {
        if (currentKey !== key) return null;
        if (!visible) {
          currentKey = '';
          loadTask = null;
          return null;
        }
        const cand = candidates[i];
        emitState('loading', { url: cand.url, fallback: i > 0 });
        try {
          let poses = null;
          if (cand.posesUrl) {
            poses = await loadPoses(cand.posesUrl);
            if (disposed || currentKey !== key) return null;
          }
          const summary = await instance.loadModel({
            url: cand.url,
            scale,
            poses,
            textureUrl: cand.textureUrl || null,
          });
          if (!summary || disposed || currentKey !== key) return null;
          lastSummary = summary;
          lastGear = 0;
          lastPose = null;
          if (poses) applyPoseTargets(instance, spec?.pose || null);
          if (visible) instance.resume();
          else instance.pause();
          emitState('ready', {
            summary,
            url: cand.url,
            pose: lastPose ? { ...lastPose } : null,
          });
          return summary;
        } catch (error) {
          if (disposed || currentKey !== key) return null;
          lastFailure = error;
        }
      }
      if (disposed || currentKey !== key) return null;
      currentKey = '';
      loadTask = null;
      lastError = lastFailure;
      emitState('error', {
        error: lastFailure,
        url: candidates[0] ? candidates[0].url : '',
      });
      return null;
    });
  }

  /**
   * 展示/切换模型。同一个候选链+scale 重复调用是幂等的：只 resume 并按最新
   * detail 姿态目标重算 FSLTL 襟翼/起落架，不重复下载。
   *
   * @param {{url?: string, baseUrl?: string, scale?: number, poses?: object|null,
   *   meta?: object|null, pose?: object|null}} [spec]
   * @returns {Promise<object|null>} 加载摘要；失败或被取代时 resolve(null)。
   */
  function show(spec = {}) {
    if (disposed) return Promise.resolve(null);
    const url = typeof spec?.url === 'string' ? spec.url : '';
    const scale =
      Number.isFinite(spec?.scale) && spec.scale > 0 ? spec.scale : 1;
    if (!url) return Promise.resolve(lastSummary);
    visible = true;
    const seq = (requestSeq += 1);
    return buildCandidates(spec, url).then((candidates) => {
      if (disposed) return null;
      if (seq !== requestSeq) {
        // 被更新的 show() 取代：跟随当前任务，不另起加载。
        return loadTask || lastSummary;
      }
      const key = `${candidates.map((c) => c.url).join('>')}|${scale}`;
      if (currentKey === key && loadTask) {
        if (viewer && viewer.state === 'ready') {
          viewer.resume();
          if (lastPose) applyPoseTargets(viewer, spec?.pose || null);
        }
        return loadTask;
      }
      currentKey = key;
      lastError = null;
      lastCandidates = candidates;
      loadTask = runLoad(key, candidates, scale, spec);
      return loadTask;
    });
  }

  /** 暂停渲染（块收起 / 卡片折叠 / 卡片隐藏）。资源保留，再次 show 恢复。 */
  function hide() {
    visible = false;
    if (viewer && typeof viewer.pause === 'function') viewer.pause();
  }

  /** 释放全部 three 资源；幂等。 */
  function dispose() {
    if (disposed) return disposeSummary;
    disposed = true;
    visible = false;
    currentKey = '';
    loadTask = null;
    viewerTask = null;
    lastCandidates = [];
    lastPose = null;
    fsltlCache.clear();
    const instance = viewer;
    viewer = null;
    disposeSummary =
      instance && typeof instance.dispose === 'function'
        ? instance.dispose()
        : null;
    emitState('disposed', {});
    return disposeSummary;
  }

  function getState() {
    return state;
  }

  function getStats() {
    return {
      state,
      disposed,
      visible,
      url: currentKey,
      summary: lastSummary,
      error: lastError ? String(lastError?.message || lastError) : null,
      pose: lastPose ? { ...lastPose } : null,
      candidates: lastCandidates.map((c) => ({
        url: c.url,
        posesUrl: c.posesUrl || null,
        textureUrl: c.textureUrl || null,
        nearFamily: c.nearFamily || null,
      })),
      viewer:
        viewer && typeof viewer.getStats === 'function'
          ? viewer.getStats()
          : null,
    };
  }

  return { show, hide, dispose, getState, getStats };
}

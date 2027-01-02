/**
 * 机型 / 涂装展厅与回归出图舞台（three.js 动态加载块）。
 *
 * 复用详情卡 3D 机模的 viewer.js（GLTFLoader + Meshopt + fit + retarget + dispose），
 * 在其上提供预设切换、FSLTL 姿态通道、离屏 16:9 / 4:5 出图与指标计算。
 */
import { createFlightCardModelViewer } from '../flightCardModel/viewer.js';
import { classifyPoseAnims } from '../flightCardModel/poses.js';
import {
  EXPORT_PRESETS,
  GALLERY_EXPORT_MARGIN,
  GALLERY_PRESETS,
  analyzeImageData,
  dHashFromImageData,
  exportPresetById,
  galleryMetricFailures,
  galleryPresetById,
  normalizePoseValue,
} from './galleryModel.js';

async function fetchPoses(url) {
  if (!url) return null;
  const response = await fetch(url);
  if (!response || !response.ok)
    throw new Error(`poses ${response?.status || 'error'}`);
  const json = await response.json();
  if (!json || typeof json !== 'object' || !json.anims) {
    throw new Error('poses invalid');
  }
  return json;
}

/**
 * @param {{
 *   container: HTMLElement,
 *   reducedMotion?: boolean,
 *   autoRotate?: boolean,
 *   onState?: (state: string, detail?: object) => void,
 * }} options
 */
export function createGallery3dStage(options = {}) {
  const {
    container,
    reducedMotion = false,
    autoRotate = false,
    onState = null,
  } = options;
  const viewer = createFlightCardModelViewer({
    container,
    autoRotate: autoRotate === true && !reducedMotion,
    reducedMotion,
    onEvent: (name, detail) => emit(name, detail),
  });
  const doc = globalThis.document;
  let disposed = false;
  let state = 'idle';
  let currentPreset = null;
  let summary = null;
  let lastError = null;
  let fallbackUsed = false;
  let poseValues = { gear: 1, flaps: 0.35 };
  let poseStats = null;
  let lastMetrics = null;
  let requestSeq = 0;

  function emit(name, detail = {}) {
    if (typeof onState !== 'function') return;
    try {
      onState(name, detail);
    } catch {
      /* ignore */
    }
  }

  function applyPoseChannels() {
    if (!viewer || typeof viewer.getPoseAnimNames !== 'function') {
      poseStats = {
        anims: 0,
        applied: 0,
        total: 0,
        missing: 0,
        unmapped: 0,
        ratio: 0,
      };
      return poseStats;
    }
    const names = viewer.getPoseAnimNames();
    const groups = classifyPoseAnims(Array.isArray(names) ? names : []);
    const result = {
      anims: 0,
      applied: 0,
      total: 0,
      missing: 0,
      unmapped: 0,
      gear: poseValues.gear,
      flaps: poseValues.flaps,
    };
    const applyGroup = (list, value) => {
      for (const name of list) {
        const res = viewer.applyPose(name, value);
        if (!res) continue;
        result.anims += 1;
        result.applied += res.applied || 0;
        result.total += res.total || 0;
        result.missing += res.missing || 0;
        result.unmapped += res.unmapped || 0;
      }
    };
    applyGroup(groups.gear, poseValues.gear);
    applyGroup(groups.flaps, poseValues.flaps);
    applyGroup(groups.slats, poseValues.flaps);
    result.ratio = result.total > 0 ? result.applied / result.total : 0;
    poseStats = result;
    return result;
  }

  function withTimeout(promise, ms, label) {
    let timer = 0;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * @param {string|object} presetOrId
   */
  async function setPreset(presetOrId) {
    if (disposed) return null;
    const preset =
      typeof presetOrId === 'string'
        ? galleryPresetById(presetOrId)
        : presetOrId || GALLERY_PRESETS[0];
    const seq = (requestSeq += 1);
    state = 'loading';
    lastError = null;
    fallbackUsed = false;
    lastMetrics = null;
    poseStats = null;
    emit('loading', { preset });
    try {
      let poses = null;
      let posesError = null;
      if (preset.posesUrl) {
        try {
          poses = await fetchPoses(preset.posesUrl);
        } catch (error) {
          posesError = String(error?.message || error);
        }
      }
      if (disposed || seq !== requestSeq) return null;
      let loaded = null;
      let usedUrl = preset.url;
      let usedPoses = poses;
      let usedTexture = preset.textureUrl || null;
      try {
        loaded = await withTimeout(
          viewer.loadModel({
            url: preset.url,
            scale: 1,
            poses,
            textureUrl: preset.textureUrl || null,
          }),
          30000,
          'model load',
        );
      } catch (firstError) {
        if (preset.baseUrl && preset.baseUrl !== preset.url) {
          fallbackUsed = true;
          usedUrl = preset.baseUrl;
          usedPoses = null;
          usedTexture = null;
          emit('loading', {
            preset,
            fallback: true,
            reason: String(firstError?.message || firstError),
          });
          loaded = await withTimeout(
            viewer.loadModel({
              url: preset.baseUrl,
              scale: 1,
              poses: null,
              textureUrl: null,
            }),
            30000,
            'fallback load',
          );
        } else {
          throw firstError;
        }
      }
      if (disposed || seq !== requestSeq) return null;
      currentPreset = preset;
      summary = loaded;
      applyPoseChannels();
      state = 'ready';
      const info = {
        preset,
        summary,
        fallbackUsed,
        usedUrl,
        usedPoses: Boolean(usedPoses),
        usedTexture: Boolean(usedTexture),
        posesError: posesError || null,
        pose: poseStats,
      };
      emit('ready', info);
      return info;
    } catch (error) {
      if (disposed || seq !== requestSeq) return null;
      state = 'error';
      lastError = error;
      summary = null;
      const info = {
        preset,
        error: String(error?.message || error),
      };
      emit('error', info);
      return null;
    }
  }

  function setPose(values = {}) {
    poseValues = {
      gear: normalizePoseValue(
        values.gear === undefined ? poseValues.gear : values.gear,
      ),
      flaps: normalizePoseValue(
        values.flaps === undefined ? poseValues.flaps : values.flaps,
      ),
    };
    applyPoseChannels();
    return { pose: poseValues, applied: poseStats };
  }

  async function imageDataFromDataUrl(dataUrl) {
    const img = new Image();
    img.src = dataUrl;
    if (typeof img.decode === 'function') await img.decode();
    const canvas = doc.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  async function captureMetrics({
    width = 640,
    height = 360,
    margin = GALLERY_EXPORT_MARGIN,
  } = {}) {
    if (state !== 'ready') throw new Error('模型尚未就绪');
    const captured = await viewer.captureImage({ width, height, margin });
    const imageData = await imageDataFromDataUrl(captured.dataUrl);
    const metrics = analyzeImageData(imageData);
    const dHash = dHashFromImageData(imageData);
    const failures = galleryMetricFailures(metrics);
    return {
      ...metrics,
      dHash,
      failures,
      margin,
      ok: failures.length === 0,
    };
  }

  async function measure(opts = {}) {
    if (disposed) return null;
    const metrics = await captureMetrics({
      width: opts.width || 640,
      height: opts.height || 360,
      margin: opts.margin || GALLERY_EXPORT_MARGIN,
    });
    lastMetrics = metrics;
    return metrics;
  }

  async function exportImage(exportId = 'wide', { download = false } = {}) {
    if (disposed) return null;
    const preset = exportPresetById(exportId);
    const captured = await viewer.captureImage({
      width: preset.width,
      height: preset.height,
      margin: GALLERY_EXPORT_MARGIN,
    });
    const blob = await (await fetch(captured.dataUrl)).blob();
    const imageData = await imageDataFromDataUrl(captured.dataUrl);
    const metrics = analyzeImageData(imageData);
    const dHash = dHashFromImageData(imageData);
    const failures = galleryMetricFailures(metrics);
    let downloadTriggered = false;
    if (
      download &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      try {
        const url = URL.createObjectURL(blob);
        const a = doc.createElement('a');
        a.href = url;
        a.download = `flightweb-${currentPreset?.id || 'model'}-${preset.id}-${preset.width}x${preset.height}.png`;
        a.style.display = 'none';
        doc.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        downloadTriggered = true;
      } catch {
        downloadTriggered = false;
      }
    }
    const info = {
      exportId: preset.id,
      width: preset.width,
      height: preset.height,
      bytes: blob.size,
      dHash,
      metrics,
      failures,
      ok: failures.length === 0,
      downloadTriggered,
    };
    lastMetrics = info;
    return info;
  }

  function setAutoRotate(on) {
    viewer.setAutoRotate(Boolean(on) && !reducedMotion);
  }

  function getStats() {
    return {
      state,
      preset: currentPreset,
      summary,
      fallbackUsed,
      pose: poseStats,
      poseValues: { ...poseValues },
      metrics: lastMetrics,
      error: lastError ? String(lastError?.message || lastError) : null,
      viewer: viewer.getStats(),
      exportPresets: EXPORT_PRESETS.map((p) => ({ ...p })),
    };
  }

  function pause() {
    viewer.pause();
  }

  function resume() {
    viewer.resume();
  }

  function dispose() {
    if (disposed) return { geometries: 0, materials: 0, textures: 0 };
    disposed = true;
    state = 'disposed';
    return viewer.dispose();
  }

  return {
    setPreset,
    setPose,
    measure,
    exportImage,
    setAutoRotate,
    pause,
    resume,
    dispose,
    getStats,
    get canvas() {
      return container.querySelector('canvas');
    },
    get state() {
      return state;
    },
  };
}

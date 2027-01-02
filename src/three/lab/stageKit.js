/**
 * 3D 实验室局部舞台共用底座（three.js 懒加载块）。
 *
 * 只负责 renderer / camera / 灯光 / 生命周期（ResizeObserver、IntersectionObserver、
 * visibilitychange、contextlost、dispose）与按需 rAF；世界内容由各场景 stage 构建。
 * 不 import Cesium，不进入首屏主包；每个场景通过自己的动态 import 入口按需加载。
 */
import {
  ACESFilmicToneMapping,
  DirectionalLight,
  HemisphereLight,
  PerspectiveCamera,
  SRGBColorSpace,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  DEFAULT_FIT_MARGIN,
  DEFAULT_FOV_DEG,
  dprCapFor,
  fitView,
  pickPixelRatio,
} from '../flightCardModel/fit.js';
import {
  disposeObject3D,
  disposeRenderer,
} from '../flightCardModel/dispose.js';

/**
 * @param {{
 *   container: HTMLElement,
 *   fovDeg?: number,
 *   fitMargin?: number,
 *   controls?: boolean,
 *   reducedMotion?: boolean,
 *   onEvent?: (name: string, detail?: object) => void,
 *   onResize?: (size: {width: number, height: number}) => void,
 * }} options
 */
export function createStageHost(options = {}) {
  const { container } = options;
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error('createStageHost: container 必须是 HTMLElement');
  }
  const doc = globalThis.document;
  const win = globalThis.window || null;
  const reducedMotion = options.reducedMotion === true;
  const fovDeg =
    Number.isFinite(options.fovDeg) && options.fovDeg > 0
      ? options.fovDeg
      : DEFAULT_FOV_DEG;
  const fitMargin =
    Number.isFinite(options.fitMargin) && options.fitMargin > 0
      ? options.fitMargin
      : DEFAULT_FIT_MARGIN;
  const emit = (name, detail) => {
    if (typeof options.onEvent !== 'function') return;
    try {
      options.onEvent(name, detail);
    } catch {
      /* 宿主回调异常不能打断舞台 */
    }
  };

  let disposed = false;
  let paused = false;
  let visible = true;
  let rafId = 0;
  let lastTickMs = 0;
  let frameCb = null;
  let continuous = false;
  let width = Math.max(1, Math.floor(container.clientWidth || 320));
  let height = Math.max(1, Math.floor(container.clientHeight || 240));
  let io = null;
  let ro = null;

  const canvas = doc.createElement('canvas');
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.setAttribute('aria-hidden', 'true');
  container.appendChild(canvas);

  const renderer = new WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
  });
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  const pixelRatioCap = dprCapFor({
    deviceMemory: globalThis.navigator?.deviceMemory,
    hardwareConcurrency: globalThis.navigator?.hardwareConcurrency,
  });
  renderer.setPixelRatio(
    pickPixelRatio(globalThis.devicePixelRatio, pixelRatioCap),
  );
  renderer.setSize(width, height, false);

  const scene = new Scene();
  const camera = new PerspectiveCamera(fovDeg, width / height, 0.1, 5000);
  camera.position.set(60, 70, 110);
  camera.lookAt(0, 0, 0);

  const hemi = new HemisphereLight(0xdfe9ff, 0x0b1118, 1.15);
  scene.add(hemi);
  const keyLight = new DirectionalLight(0xffffff, 2.2);
  keyLight.position.set(80, 140, 90);
  scene.add(keyLight);
  const rimLight = new DirectionalLight(0x9fc4ff, 0.8);
  rimLight.position.set(-90, 40, -80);
  scene.add(rimLight);

  let controls = null;
  if (options.controls !== false) {
    controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.09;
    controls.enablePan = false;
    controls.rotateSpeed = 0.8;
    controls.zoomSpeed = 0.8;
    controls.minDistance = 0.5;
    controls.maxDistance = 200000;
    controls.addEventListener('change', requestRender);
  }

  function requestRender() {
    if (disposed || rafId || paused || !visible || doc?.hidden) return;
    rafId = requestAnimationFrame(tick);
  }

  function tick(now) {
    rafId = 0;
    if (disposed || paused || !visible || doc?.hidden) return;
    const dt = Math.min(0.1, Math.max(0, (now - lastTickMs) / 1000 || 0));
    lastTickMs = now;
    const moved = controls ? controls.update() === true : false;
    let keep = false;
    if (typeof frameCb === 'function') {
      try {
        keep = frameCb(dt, now) === true;
      } catch (error) {
        emit('error', { error });
        keep = false;
      }
    }
    if (renderer && scene && camera) renderer.render(scene, camera);
    if (!disposed && (keep || moved || continuous)) requestRender();
  }

  function setFrameCallback(fn) {
    frameCb = typeof fn === 'function' ? fn : null;
    requestRender();
  }

  function setContinuous(on) {
    continuous = Boolean(on);
    if (continuous) requestRender();
  }

  function resize() {
    if (disposed) return false;
    const w = Math.floor(container.clientWidth || 0);
    const h = Math.floor(container.clientHeight || 0);
    if (!(w > 0 && h > 0)) return false;
    if (w === width && h === height) return true;
    width = w;
    height = h;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (typeof options.onResize === 'function') {
      try {
        options.onResize({ width, height });
      } catch {
        /* 宿主回调异常不影响渲染 */
      }
    }
    requestRender();
    return true;
  }

  /**
   * 将相机适配到包围球。
   * @param {{center?: Vector3, radius: number, direction?: Vector3, margin?: number}} opts
   */
  function fitSphere(opts = {}) {
    const center = opts.center || new Vector3(0, 0, 0);
    const radius =
      Number.isFinite(opts.radius) && opts.radius > 0 ? opts.radius : 10;
    const dir = (opts.direction || new Vector3(0.9, 0.72, 1)).clone();
    if (dir.lengthSq() < 1e-8) dir.set(0.9, 0.72, 1);
    dir.normalize();
    const fit = fitView({
      radiusM: radius,
      fovDeg,
      aspect: camera.aspect,
      margin: Number.isFinite(opts.margin) ? opts.margin : fitMargin,
    });
    camera.position.copy(center).addScaledVector(dir, fit.distance);
    camera.near = fit.near;
    camera.far = Math.max(fit.far, radius * 40);
    camera.updateProjectionMatrix();
    if (controls) {
      controls.target.copy(center);
      controls.minDistance = Math.max(0.1, radius * 0.25);
      controls.maxDistance = Math.max(fit.distance * 3, radius * 20);
      controls.update();
    } else {
      camera.lookAt(center);
    }
    requestRender();
    return fit;
  }

  function pause() {
    paused = true;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function resume() {
    if (disposed) return;
    paused = false;
    lastTickMs = 0;
    requestRender();
  }

  function dispose() {
    if (disposed) return { geometries: 0, materials: 0, textures: 0 };
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (io) io.disconnect();
    if (ro) ro.disconnect();
    if (win) win.removeEventListener('resize', resize);
    doc?.removeEventListener('visibilitychange', onVisibilityChange);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    if (controls) {
      controls.removeEventListener('change', requestRender);
      controls.dispose();
      controls = null;
    }
    const objectSummary = disposeObject3D(scene);
    if (typeof scene.clear === 'function') scene.clear();
    const rendererSummary = disposeRenderer(renderer);
    if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    emit('dispose', { ...objectSummary, renderer: rendererSummary });
    return objectSummary;
  }

  function onVisibilityChange() {
    if (doc.hidden) {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    } else {
      lastTickMs = 0;
      requestRender();
    }
  }

  function onContextLost(event) {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    emit('contextlost');
  }

  function onContextRestored() {
    requestRender();
    emit('contextrestored');
  }

  canvas.addEventListener('webglcontextlost', onContextLost, false);
  canvas.addEventListener('webglcontextrestored', onContextRestored, false);
  doc?.addEventListener('visibilitychange', onVisibilityChange);

  const IO = globalThis.IntersectionObserver;
  if (typeof IO === 'function') {
    io = new IO(
      (entries) => {
        const entry = entries[entries.length - 1];
        const next = Boolean(entry?.isIntersecting);
        if (next === visible) return;
        visible = next;
        if (visible) {
          lastTickMs = 0;
          requestRender();
        } else if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      },
      { threshold: 0.05 },
    );
    io.observe(container);
  }
  const RO = globalThis.ResizeObserver;
  if (typeof RO === 'function') {
    ro = new RO(resize);
    ro.observe(container);
  } else if (win) {
    win.addEventListener('resize', resize);
  }

  function getStats() {
    return {
      disposed,
      width,
      height,
      dpr: renderer.getPixelRatio(),
      calls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
    };
  }

  return {
    scene,
    camera,
    renderer,
    canvas,
    controls,
    reducedMotion,
    fovDeg,
    fitMargin,
    requestRender,
    setFrameCallback,
    setContinuous,
    fitSphere,
    resize,
    pause,
    resume,
    dispose,
    getStats,
    getSize: () => ({ width, height }),
    get visible() {
      return visible && !paused && !disposed;
    },
  };
}

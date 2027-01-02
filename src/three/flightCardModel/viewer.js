/**
 * 航班详情卡 · 3D 机模独立查看器（three.js 懒加载模块）。
 *
 * ⚠️ 本文件静态 import 了 `three` 与 addons：调用方必须用动态 import 加载本模块
 * （`const mod = await import('../three/flightCardModel/viewer.js')`），确保
 * three 只在用户打开卡片时下载，不进首屏主包。
 *
 * 用法：
 *   const viewer = createFlightCardModelViewer({ container });
 *   await viewer.loadModel({ url: '/models/a320.glb', scale: 1 });
 *   viewer.applyPose('l_gear', 1);   // 仅当 loadModel 传了 poses（FSLTL poses JSON）
 *   viewer.dispose();
 *
 * 设计口径（对齐《FlightWeb × three.js 落地手册》）：
 *   - 显示比例只认 scale（与 trackedModelDisplayScale 同口径），不按像素缩模；
 *   - 相机按包围球 fit（fit.js 的 fitView）：竖直 FOV 35°、留边 1.15；
 *   - 单页只保留一个渲染器；dispose() 一次释放几何/材质/贴图/环境/渲染器；
 *   - rAF 只在可见、且镜头在动（自动旋转/交互/阻尼）时运行，静止即停；
 *   - 监听 webglcontextlost / restored，丢失时阻止默认行为并对外发事件。
 */
import {
  ACESFilmicToneMapping,
  Box3,
  DirectionalLight,
  Group,
  HemisphereLight,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  Sphere,
  SRGBColorSpace,
  TextureLoader,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  DEFAULT_FIT_MARGIN,
  DEFAULT_FOV_DEG,
  dprCapFor,
  fitView,
  pickPixelRatio,
  resolveDisplayScale,
} from './fit.js';
import {
  buildPoseRetargetMap,
  retargetPoseAnimation,
  sampleRetargetedPose,
} from './retarget.js';
import {
  disposeEnvironment,
  disposeObject3D,
  disposeRenderer,
} from './dispose.js';

/** 默认 3/4 前上方视角方向（模型约定机头朝 −X）。 */
const DEFAULT_VIEW_DIRECTION = new Vector3(-0.62, 0.34, 0.7).normalize();

/**
 * 创建一个挂在 `container` 里的详情卡机模查看器。
 *
 * @param {{
 *   container: HTMLElement,
 *   fovDeg?: number,
 *   fitMargin?: number,
 *   autoRotate?: boolean,
 *   reducedMotion?: boolean,
 *   pixelRatioCap?: number,
 *   onEvent?: (name: string, detail?: any) => void,
 * }} options
 */
export function createFlightCardModelViewer(options = {}) {
  const { container } = options;
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error(
      'createFlightCardModelViewer: container 必须是 HTMLElement',
    );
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

  let disposed = false;
  let state = 'idle';
  let contextLost = false;
  let renderer = null;
  let scene = null;
  let camera = null;
  let controls = null;
  let pmrem = null;
  let roomEnv = null;
  let envRT = null;
  let pivot = null;
  let modelInfo = null;
  let nameIndex = new Map();
  let runtimeNames = [];
  let poseMap = null;
  let retargetMap = null;
  let posePlans = new Map();
  let rafId = 0;
  let visible = true;
  let loadToken = 0;
  let autoRotate = options.autoRotate !== false && !reducedMotion;
  let lastFrameMs = 0;
  let width = 0;
  let height = 0;
  let io = null;
  let ro = null;
  let loader = null;
  let lastDisposeSummary = null;

  const emit = (name, detail) => {
    if (typeof options.onEvent !== 'function') return;
    try {
      options.onEvent(name, detail);
    } catch {
      // 宿主事件回调抛错不能打断渲染循环
    }
  };

  const canvas = doc.createElement('canvas');
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  container.appendChild(canvas);

  const pixelRatioCap =
    Number.isFinite(options.pixelRatioCap) && options.pixelRatioCap > 0
      ? options.pixelRatioCap
      : dprCapFor({
          deviceMemory: globalThis.navigator?.deviceMemory,
          hardwareConcurrency: globalThis.navigator?.hardwareConcurrency,
        });

  try {
    renderer = new WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
  } catch (err) {
    if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    state = 'error';
    emit('error', err);
    throw err;
  }
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.setPixelRatio(
    pickPixelRatio(globalThis.devicePixelRatio, pixelRatioCap),
  );

  width = Math.max(1, Math.floor(container.clientWidth || 320));
  height = Math.max(1, Math.floor(container.clientHeight || 240));
  renderer.setSize(width, height, false);

  scene = new Scene();
  camera = new PerspectiveCamera(fovDeg, width / height, 0.1, 1000);

  const hemi = new HemisphereLight(0xdfe9ff, 0x1b232b, 1.15);
  scene.add(hemi);
  const keyLight = new DirectionalLight(0xffffff, 2.4);
  keyLight.position.set(-4, 6, 5);
  scene.add(keyLight);
  const rimLight = new DirectionalLight(0x9fc4ff, 1.1);
  rimLight.position.set(5, 3, -6);
  scene.add(rimLight);

  try {
    pmrem = new PMREMGenerator(renderer);
    roomEnv = new RoomEnvironment();
    envRT = pmrem.fromScene(roomEnv, 0.04);
    scene.environment = envRT.texture;
  } catch {
    // 环境贴图失败不影响主流程：三盏灯还在，材质仍是 PBR 直光
    pmrem = null;
    roomEnv = null;
    envRT = null;
  }

  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.rotateSpeed = 0.85;
  controls.zoomSpeed = 0.8;
  controls.autoRotate = autoRotate;
  controls.autoRotateSpeed = 2.0;
  controls.minDistance = 0.1;
  controls.maxDistance = 1000;
  controls.target.set(0, 0, 0);
  controls.addEventListener('change', invalidate);

  function setState(next) {
    state = next;
  }

  function schedule() {
    if (rafId || disposed || !visible || doc.hidden) return;
    rafId = requestAnimationFrame(frame);
  }

  function invalidate() {
    schedule();
  }

  function frame() {
    rafId = 0;
    if (disposed) return;
    const started = performance.now();
    let changed = false;
    if (controls) changed = controls.update();
    if (renderer && scene && camera) renderer.render(scene, camera);
    lastFrameMs = performance.now() - started;
    if (changed && !disposed) schedule();
  }

  function fitCameraToModel({
    resetDirection = false,
    marginOverride = 0,
  } = {}) {
    if (!modelInfo || !camera) return;
    const margin =
      Number.isFinite(marginOverride) && marginOverride > 0
        ? marginOverride
        : fitMargin;
    const fit = fitView({
      radiusM: modelInfo.radiusM,
      fovDeg,
      aspect: camera.aspect,
      margin,
    });
    modelInfo.fitDistance = fit.distance;
    camera.near = fit.near;
    camera.far = fit.far;
    camera.updateProjectionMatrix();
    controls.minDistance = Math.max(0.1, modelInfo.radiusM * 1.15);
    // 窄画幅（如卡片被折窄）时 fit 距离会超过 6r，maxDistance 必须跟着放大，
    // 否则 OrbitControls.update() 会把相机钳回 6r，模型被裁边。
    controls.maxDistance = Math.max(
      controls.minDistance * 2,
      modelInfo.radiusM * 6,
      fit.distance * 2,
    );
    const dir = camera.position.clone().sub(controls.target);
    if (resetDirection || dir.lengthSq() < 1e-8) {
      dir.copy(DEFAULT_VIEW_DIRECTION);
      camera.position.copy(controls.target).addScaledVector(dir, fit.distance);
    } else {
      dir.normalize();
      const current = camera.position.distanceTo(controls.target);
      if (current < fit.distance) {
        camera.position
          .copy(controls.target)
          .addScaledVector(dir, fit.distance);
      }
    }
    camera.lookAt(controls.target);
    controls.update();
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
    fitCameraToModel({ resetDirection: false });
    invalidate();
    return true;
  }

  function clearModel() {
    if (pivot && scene) scene.remove(pivot);
    if (pivot) disposeObject3D(pivot);
    pivot = null;
    modelInfo = null;
    nameIndex = new Map();
    runtimeNames = [];
    poseMap = null;
    retargetMap = null;
    posePlans = new Map();
  }

  function retargetSummary() {
    if (!poseMap) return null;
    const sources = new Set();
    for (const def of Object.values(poseMap.anims || {})) {
      for (const name of Object.keys(def?.nodes || {})) sources.add(name);
    }
    return {
      runtimeNodes: runtimeNames.length,
      sourceNodes: sources.size,
      mapped: retargetMap ? retargetMap.size : 0,
    };
  }

  /**
   * 加载并展示一架飞机（可重复调用：先清旧模型再挂新模型）。
   *
   * @param {{url: string, scale?: number, poses?: object|null, textureUrl?: string|null}} source
   *   textureUrl：FSLTL 航司图集（与 official 底模 UV 同源，V 方向相反），替换
   *   material.name 含 livery 的贴图；加载失败只保留 GLB 自带涂装，不影响模型。
   * @returns {Promise<object|null>} 摘要（radiusM/bounds/节点数/retarget 统计）
   */
  async function loadModel(source = {}) {
    if (disposed) throw new Error('loadModel: viewer 已 dispose');
    const url = typeof source.url === 'string' ? source.url : '';
    if (!url) throw new Error('loadModel: 缺少 url');
    const token = (loadToken += 1);
    setState('loading');
    emit('loading', { url });
    if (!loader) {
      loader = new GLTFLoader();
      // 涂装 GLB（/models/liveries/<family>/<airline>.glb）经 gltfpack 压缩，
      // 必需扩展 EXT_meshopt_compression；不装解码器会整块解析失败。
      loader.setMeshoptDecoder(MeshoptDecoder);
    }
    let overlayTexture = null;
    try {
      const gltf = await loader.loadAsync(url);
      if (disposed || token !== loadToken) {
        if (gltf?.scene) disposeObject3D(gltf.scene);
        return null;
      }
      if (typeof source.textureUrl === 'string' && source.textureUrl) {
        try {
          overlayTexture = await new TextureLoader().loadAsync(
            source.textureUrl,
          );
          if (disposed || token !== loadToken) {
            overlayTexture.dispose();
            if (gltf?.scene) disposeObject3D(gltf.scene);
            return null;
          }
          // official 底模的 UV 已按 glTF 方向归一化（映射层 v'=1-v 已烘进 GLB），
          // 航司图集与 glTF UV 同向：保留 TextureLoader 默认 flipY=true 会上下颠倒，
          // 实测 flipY=false 才与 Cesium 侧显示一致。
          overlayTexture.flipY = false;
          overlayTexture.colorSpace = SRGBColorSpace;
          const maxAniso = renderer?.capabilities?.getMaxAnisotropy
            ? renderer.capabilities.getMaxAnisotropy()
            : 1;
          overlayTexture.anisotropy = Math.min(8, maxAniso || 1);
        } catch {
          overlayTexture = null; // 图集缺失/解码失败 → 保留 GLB 自带涂装
        }
      }
      const model = gltf?.scene || gltf?.scenes?.[0] || null;
      if (!model) throw new Error('loadModel: GLB 无场景节点');

      clearModel();
      const scale = resolveDisplayScale(source.scale);
      if (scale !== 1) model.scale.multiplyScalar(scale);

      pivot = new Group();
      pivot.add(model);
      pivot.updateMatrixWorld(true);
      const rawBox = new Box3().setFromObject(pivot);
      if (!rawBox.isEmpty()) {
        const center = rawBox.getCenter(new Vector3());
        model.position.sub(center);
        pivot.updateMatrixWorld(true);
      }
      const box = new Box3().setFromObject(pivot);
      const size = box.isEmpty()
        ? new Vector3(1, 1, 1)
        : box.getSize(new Vector3());
      const sphere = box.isEmpty()
        ? new Sphere(new Vector3(), 1)
        : box.getBoundingSphere(new Sphere());
      const radiusM =
        Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere.radius : 1;

      nameIndex = new Map();
      runtimeNames = [];
      let meshCount = 0;
      let triangles = 0;
      model.traverse((object) => {
        if (object.name) {
          if (!nameIndex.has(object.name)) nameIndex.set(object.name, object);
          runtimeNames.push(object.name);
        }
        if (object.isMesh) {
          meshCount += 1;
          const geometry = object.geometry;
          if (geometry?.index?.count) {
            triangles += geometry.index.count / 3;
          } else if (geometry?.attributes?.position?.count) {
            triangles += geometry.attributes.position.count / 3;
          }
        }
      });

      let texturePainted = 0;
      if (overlayTexture) {
        model.traverse((object) => {
          if (!object.isMesh) return;
          const materials = Array.isArray(object.material)
            ? object.material
            : [object.material];
          for (const material of materials) {
            if (!material || !/livery/i.test(material.name || '')) continue;
            if (material.map && material.map !== overlayTexture) {
              material.map.dispose?.();
            }
            material.map = overlayTexture;
            if (material.color && typeof material.color.setRGB === 'function') {
              material.color.setRGB(1, 1, 1);
            }
            material.needsUpdate = true;
            texturePainted += 1;
          }
        });
        if (texturePainted === 0) {
          overlayTexture.dispose();
          overlayTexture = null;
        } else {
          overlayTexture = null; // 归材质持有，disposeObject3D 统一释放
        }
      }

      scene.add(pivot);
      modelInfo = {
        radiusM,
        bounds: { x: size.x, y: size.y, z: size.z },
        nodeCount: runtimeNames.length,
        meshCount,
        triangles: Math.round(triangles),
        scale,
        texturePainted,
        fitDistance: 0,
      };

      poseMap =
        source.poses && typeof source.poses === 'object' ? source.poses : null;
      retargetMap = poseMap
        ? buildPoseRetargetMap(runtimeNames, poseMap)
        : null;
      posePlans = new Map();

      fitCameraToModel({ resetDirection: true });
      setState('ready');
      invalidate();
      const summary = {
        ...modelInfo,
        bounds: { ...modelInfo.bounds },
        retarget: retargetSummary(),
      };
      emit('ready', summary);
      return summary;
    } catch (err) {
      if (overlayTexture) {
        overlayTexture.dispose();
        overlayTexture = null;
      }
      if (token === loadToken && !disposed) {
        setState('error');
        emit('error', err);
      }
      throw err;
    }
  }

  /**
   * 把 poses 里的一条动画按归一化值（0..1）写到已 retarget 的运行时节点上。
   * 仅在 loadModel 传入了 poses 时有效。返回实际写入/缺失计数。
   */
  function applyPose(animName, value01 = 1) {
    if (!poseMap || !retargetMap || !nameIndex.size) {
      return { applied: 0, total: 0, missing: 0, unmapped: 0, animName };
    }
    let plan = posePlans.get(animName);
    if (!plan) {
      plan = retargetPoseAnimation(
        runtimeNames,
        poseMap,
        animName,
        retargetMap,
      );
      if (plan) posePlans.set(animName, plan);
    }
    if (!plan) {
      return { applied: 0, total: 0, missing: 0, unmapped: 0, animName };
    }
    const values = sampleRetargetedPose(plan, value01);
    let applied = 0;
    for (const item of values) {
      const node = nameIndex.get(item.runtime);
      if (!node) continue;
      node.position.fromArray(item.position);
      node.quaternion.fromArray(item.quaternion);
      node.scale.fromArray(item.scale);
      node.updateMatrix?.();
      applied += 1;
    }
    invalidate();
    return {
      applied,
      total: values.length,
      missing: values.length - applied,
      unmapped: plan.unmapped.length,
      animName,
      tmax: plan.tmax,
    };
  }

  function getPoseAnimNames() {
    return poseMap ? Object.keys(poseMap.anims || {}) : [];
  }

  function setAutoRotate(on) {
    autoRotate = Boolean(on) && !reducedMotion;
    if (controls) controls.autoRotate = autoRotate;
    invalidate();
  }

  function getStats() {
    return {
      state,
      contextLost,
      disposed,
      width,
      height,
      dpr: renderer ? renderer.getPixelRatio() : null,
      fovDeg,
      fitMargin,
      aspect: camera ? camera.aspect : null,
      distance: camera ? camera.position.length() : null,
      near: camera ? camera.near : null,
      far: camera ? camera.far : null,
      radiusM: modelInfo ? modelInfo.radiusM : null,
      bounds: modelInfo ? { ...modelInfo.bounds } : null,
      nodeCount: modelInfo ? modelInfo.nodeCount : null,
      meshCount: modelInfo ? modelInfo.meshCount : null,
      triangles: modelInfo ? modelInfo.triangles : null,
      fitDistance: modelInfo ? modelInfo.fitDistance : null,
      calls: renderer ? renderer.info.render.calls : null,
      renderTriangles: renderer ? renderer.info.render.triangles : null,
      geometries: renderer ? renderer.info.memory.geometries : null,
      textures: renderer ? renderer.info.memory.textures : null,
      lastFrameMs,
      autoRotate,
      retarget: retargetSummary(),
    };
  }

  function pause() {
    visible = false;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function resume() {
    if (disposed) return;
    visible = true;
    invalidate();
  }

  function dispose() {
    if (disposed) {
      return (
        lastDisposeSummary || {
          geometries: 0,
          materials: 0,
          textures: 0,
          env: null,
          renderer: { disposed: false, contextReleased: false },
        }
      );
    }
    disposed = true;
    loadToken += 1;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (io) {
      io.disconnect();
      io = null;
    }
    if (ro) {
      ro.disconnect();
      ro = null;
    }
    if (win) win.removeEventListener('resize', onWindowResize);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    if (controls) {
      controls.removeEventListener('change', invalidate);
      controls.dispose();
      controls = null;
    }
    if (pivot && scene) scene.remove(pivot);
    const objectSummary = disposeObject3D(pivot);
    pivot = null;
    const envSummary = disposeEnvironment({
      pmremGenerator: pmrem,
      renderTarget: envRT,
      roomEnvironment: roomEnv,
    });
    pmrem = null;
    envRT = null;
    roomEnv = null;
    if (scene) {
      scene.environment = null;
      if (typeof scene.clear === 'function') scene.clear();
      scene = null;
    }
    const rendererSummary = disposeRenderer(renderer);
    renderer = null;
    camera = null;
    if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    modelInfo = null;
    nameIndex = new Map();
    runtimeNames = [];
    poseMap = null;
    retargetMap = null;
    posePlans = new Map();
    state = 'disposed';
    lastDisposeSummary = {
      ...objectSummary,
      env: envSummary,
      renderer: rendererSummary,
    };
    emit('dispose', lastDisposeSummary);
    return lastDisposeSummary;
  }

  function onWindowResize() {
    resize();
  }

  function onVisibilityChange() {
    if (doc.hidden) {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    } else {
      invalidate();
    }
  }

  function onContextLost(event) {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    contextLost = true;
    emit('contextlost');
  }

  function onContextRestored() {
    contextLost = false;
    invalidate();
    emit('contextrestored');
  }

  canvas.addEventListener('webglcontextlost', onContextLost, false);
  canvas.addEventListener('webglcontextrestored', onContextRestored, false);
  doc.addEventListener('visibilitychange', onVisibilityChange);

  const IO = globalThis.IntersectionObserver;
  if (typeof IO === 'function') {
    io = new IO(
      (entries) => {
        const entry = entries[entries.length - 1];
        const nowVisible = Boolean(entry?.isIntersecting);
        if (nowVisible === visible) return;
        if (nowVisible) resume();
        else pause();
      },
      { threshold: 0.05 },
    );
    io.observe(container);
  }
  const RO = globalThis.ResizeObserver;
  if (typeof RO === 'function') {
    ro = new RO(() => {
      resize();
    });
    ro.observe(container);
  } else if (win) {
    win.addEventListener('resize', onWindowResize);
  }

  /**
   * 离屏预览导出：临时按目标尺寸/像素比 1 渲染，留边默认 1.22，返回 PNG dataURL。
   * 渲染完立即恢复原尺寸、像素比与相机；任何异常都会走 finally 恢复。
   */
  async function captureImage({
    width: outW = 1200,
    height: outH = 675,
    margin = 1.22,
    mimeType = 'image/png',
  } = {}) {
    if (disposed) throw new Error('captureImage: viewer 已 dispose');
    if (!renderer || !camera || !scene || !modelInfo) {
      throw new Error('captureImage: 模型未加载');
    }
    const w = Math.max(1, Math.round(Number(outW) || 1200));
    const h = Math.max(1, Math.round(Number(outH) || 675));
    const prevW = width;
    const prevH = height;
    const prevRatio = renderer.getPixelRatio();
    const prevAspect = camera.aspect;
    const prevNear = camera.near;
    const prevFar = camera.far;
    const prevCamPos = camera.position.clone();
    const prevCamQuat = camera.quaternion.clone();
    const prevTarget = controls ? controls.target.clone() : null;
    const prevEnabled = controls ? controls.enabled : null;
    let dataUrl = '';
    try {
      if (controls) controls.enabled = false;
      renderer.setPixelRatio(1);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      const fit = fitView({
        radiusM: modelInfo.radiusM,
        fovDeg,
        aspect: camera.aspect,
        margin: Number.isFinite(margin) && margin > 0 ? margin : 1.22,
      });
      camera.near = fit.near;
      camera.far = fit.far;
      camera.updateProjectionMatrix();
      const dir = camera.position.clone().sub(controls.target);
      if (dir.lengthSq() < 1e-8) dir.copy(DEFAULT_VIEW_DIRECTION);
      dir.normalize();
      camera.position.copy(controls.target).addScaledVector(dir, fit.distance);
      camera.lookAt(controls.target);
      camera.updateMatrixWorld(true);
      renderer.render(scene, camera);
      dataUrl = canvas.toDataURL(mimeType);
      if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        throw new Error('captureImage: toDataURL 返回为空或被标记为不安全');
      }
    } finally {
      renderer.setPixelRatio(prevRatio);
      renderer.setSize(prevW, prevH, false);
      camera.aspect = prevAspect;
      camera.near = prevNear;
      camera.far = prevFar;
      camera.position.copy(prevCamPos);
      camera.quaternion.copy(prevCamQuat);
      if (controls && prevTarget) controls.target.copy(prevTarget);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      if (controls) controls.enabled = prevEnabled !== false;
      renderer.render(scene, camera);
    }
    return { dataUrl, width: w, height: h, margin, mimeType };
  }

  invalidate();

  return {
    loadModel,
    applyPose,
    getPoseAnimNames,
    setAutoRotate,
    captureImage,
    getStats,
    resize,
    pause,
    resume,
    dispose,
    get state() {
      return state;
    },
  };
}

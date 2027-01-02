/**
 * 尾迹 / 气流粒子演示舞台（three.js 动态加载块）。
 *
 * 固定粒子池 + 自定义 ShaderMaterial 柔光点精灵；凝结尾迹为简化 DEMO 判据，
 * 涡核/下沉/宽度/透明度按 particleModel.js 的公式计算，仅作示意。
 */
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  Float32BufferAttribute,
  Group,
  LineSegments,
  LineBasicMaterial,
  Mesh,
  MeshStandardMaterial,
  Points,
  ShaderMaterial,
  Vector2,
  Vector3,
} from 'three';
import { createStageHost } from '../lab/stageKit.js';
import { disposeObject3D } from '../flightCardModel/dispose.js';
import {
  contrailAlpha,
  createRng,
  demoWakeParams,
  wakeWidthM,
} from './particleModel.js';

const VISUAL_BACK_SPEED_MPS = 26;
const EMITTER_X_M = 10.5;
const EMITTER_Y_M = -1.2;
const EMITTER_Z_M = 1.8;
const FIXED_STEP_S = 1 / 60;

function makeParticleMaterial() {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    uniforms: {
      uFocalPx: { value: 600 },
      uColor: { value: new Vector3(0.86, 0.93, 1.0) },
    },
    vertexShader: `
      attribute float aAlpha;
      attribute float aSize;
      varying float vAlpha;
      uniform float uFocalPx;
      void main() {
        vAlpha = aAlpha;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = aSize * uFocalPx / max(1.0, -mv.z);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      varying float vAlpha;
      uniform vec3 uColor;
      void main() {
        if (vAlpha <= 0.002) discard;
        vec2 c = gl_PointCoord - vec2(0.5);
        float d = length(c);
        if (d > 0.5) discard;
        float soft = smoothstep(0.5, 0.12, d);
        gl_FragColor = vec4(uColor, vAlpha * soft);
      }
    `,
  });
}

function buildAircraft() {
  const group = new Group();
  group.name = 'demo-aircraft';
  const mat = new MeshStandardMaterial({
    color: 0xd9e8f5,
    roughness: 0.42,
    metalness: 0.25,
    emissive: 0x0a1622,
    emissiveIntensity: 0.35,
  });
  const accent = new MeshStandardMaterial({
    color: 0x65c9ff,
    roughness: 0.5,
    metalness: 0.2,
    emissive: 0x0a2c44,
    emissiveIntensity: 0.5,
  });
  const fuselage = new Mesh(new CylinderGeometry(1.5, 1.5, 30, 14), mat);
  fuselage.rotation.x = Math.PI / 2;
  group.add(fuselage);
  const nose = new Mesh(new ConeGeometry(1.5, 5.5, 14), mat);
  nose.rotation.x = -Math.PI / 2;
  nose.position.z = -17.75;
  group.add(nose);
  const tailCone = new Mesh(new ConeGeometry(1.1, 5, 12), mat);
  tailCone.rotation.x = Math.PI / 2;
  tailCone.position.z = 17;
  group.add(tailCone);
  const wing = new Mesh(new BoxGeometry(36, 0.5, 4.2), mat);
  wing.position.set(0, -0.2, 0.5);
  group.add(wing);
  const tailWing = new Mesh(new BoxGeometry(12, 0.4, 2.4), accent);
  tailWing.position.set(0, 0.6, 15.5);
  group.add(tailWing);
  const fin = new Mesh(new BoxGeometry(0.5, 5.6, 3.4), accent);
  fin.position.set(0, 3.2, 15.2);
  fin.rotation.x = -0.18;
  group.add(fin);
  group.position.set(0, 0, 0);
  return group;
}

/**
 * @param {{
 *   container: HTMLElement,
 *   reducedMotion?: boolean,
 *   onState?: (state: string, detail?: object) => void,
 * }} options
 */
export function createParticles3dStage(options = {}) {
  const { container, reducedMotion = false, onState = null } = options;
  const host = createStageHost({
    container,
    reducedMotion,
    controls: true,
    onEvent: (name, detail) => emit(name, detail),
  });
  const params = demoWakeParams();
  const capacity = params.capacity;
  let disposed = false;
  let running = false;
  let simTimeS = 0;
  let emitted = 0;
  let nextSlot = 0;
  let emitAccumulator = 0;
  let rng = createRng(params.seed);
  let activeCount = 0;
  let world = null;
  let points = null;
  let geometry = null;
  let material = null;
  let stats = { state: 'idle' };

  // 粒子池（固定容量，无每帧分配）。
  const active = new Uint8Array(capacity);
  const age = new Float32Array(capacity);
  const srcSign = new Int8Array(capacity);
  const jitterX = new Float32Array(capacity);
  const jitterY = new Float32Array(capacity);
  const jitterZ = new Float32Array(capacity);
  const pos = new Float32Array(capacity * 3);
  const alpha = new Float32Array(capacity);
  const size = new Float32Array(capacity);

  function emit(state, detail = {}) {
    if (typeof onState !== 'function') return;
    try {
      onState(state, detail);
    } catch {
      /* ignore */
    }
  }

  function clearWorld() {
    if (!world) return;
    host.scene.remove(world);
    disposeObject3D(world);
    world = null;
    points = null;
    geometry = null;
    material = null;
  }

  function buildScene() {
    const group = new Group();
    group.name = 'particles-world';
    group.add(buildAircraft());

    geometry = new BufferGeometry();
    // 直接引用固定类型数组（BufferAttribute 不复制数组），
    // 每帧只更新 needsUpdate 即可写回 GPU；Float32BufferAttribute 会拷贝数组，
    // 导致模拟数组与 GPU 缓冲脱节（粒子永远停在初始 0）。
    geometry.setAttribute('position', new BufferAttribute(pos, 3));
    geometry.setAttribute('aAlpha', new BufferAttribute(alpha, 1));
    geometry.setAttribute('aSize', new BufferAttribute(size, 1));
    material = makeParticleMaterial();
    points = new Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = 5;
    group.add(points);

    // 地面参考网格线（仅作空间纵深参照）。
    const gridPositions = [];
    const half = 70;
    for (let i = -2; i <= 2; i += 1) {
      gridPositions.push(
        -half,
        -14,
        40 + i * 70,
        half,
        -14,
        40 + i * 70,
        i * 30,
        -14,
        -40,
        i * 30,
        -14,
        360,
      );
    }
    const gridGeo = new BufferGeometry();
    gridGeo.setAttribute(
      'position',
      new Float32BufferAttribute(gridPositions, 3),
    );
    group.add(
      new LineSegments(
        gridGeo,
        new LineBasicMaterial({
          color: 0x28516b,
          transparent: true,
          opacity: 0.35,
        }),
      ),
    );

    world = group;
    host.scene.add(group);
    host.fitSphere({
      center: new Vector3(0, -1, 48),
      radius: 62,
      direction: new Vector3(0.95, 0.62, 1.25),
    });
    updateFocalUniform();
  }

  function updateFocalUniform() {
    if (!material) return;
    const sizePx = host.renderer.getDrawingBufferSize(new Vector2());
    const fovRad = (host.fovDeg * Math.PI) / 180;
    material.uniforms.uFocalPx.value = sizePx.y / (2 * Math.tan(fovRad / 2));
  }

  function resetState() {
    active.fill(0);
    age.fill(0);
    alpha.fill(0);
    size.fill(0);
    pos.fill(0);
    emitted = 0;
    simTimeS = 0;
    nextSlot = 0;
    emitAccumulator = 0;
    activeCount = 0;
    rng = createRng(params.seed);
    syncAttributes();
  }

  function spawnOne() {
    const slot = nextSlot;
    nextSlot = (nextSlot + 1) % capacity;
    active[slot] = 1;
    age[slot] = 0;
    srcSign[slot] = emitted % 2 === 0 ? -1 : 1;
    jitterX[slot] = rng() * 2 - 1;
    jitterY[slot] = rng() * 2 - 1;
    jitterZ[slot] = rng() * 2 - 1;
    emitted += 1;
  }

  function stepSimulation(dt) {
    const d = Math.min(0.1, Math.max(0, dt));
    if (d <= 0) return;
    simTimeS += d;
    emitAccumulator += d * params.emitRate;
    const spawnCount = Math.floor(emitAccumulator + 1e-9);
    for (let i = 0; i < spawnCount; i += 1) spawnOne();
    emitAccumulator = Math.max(0, emitAccumulator - spawnCount);
    let count = 0;
    for (let i = 0; i < capacity; i += 1) {
      if (!active[i]) {
        alpha[i] = 0;
        continue;
      }
      age[i] += d;
      if (age[i] >= params.maxLifeS) {
        active[i] = 0;
        alpha[i] = 0;
        size[i] = 0;
        continue;
      }
      count += 1;
      const a = age[i];
      const width = wakeWidthM(params.width0M, params.kw, a);
      const sign = srcSign[i] || 1;
      const spread = width * 0.5 * (0.35 + Math.abs(jitterX[i]) * 0.85);
      const x = sign * EMITTER_X_M + sign * spread + jitterX[i] * 0.6;
      const y =
        EMITTER_Y_M - params.sinkMs * a + jitterY[i] * (0.45 + 0.07 * a);
      const z =
        EMITTER_Z_M + VISUAL_BACK_SPEED_MPS * a + jitterZ[i] * (0.5 + 0.25 * a);
      pos[i * 3] = x;
      pos[i * 3 + 1] = y;
      pos[i * 3 + 2] = z;
      alpha[i] = contrailAlpha(a, params.maxLifeS) * 0.65;
      size[i] = 2.0 + 0.26 * a;
    }
    activeCount = count;
  }

  function syncAttributes() {
    if (!geometry) return;
    const posAttr = geometry.getAttribute('position');
    const alphaAttr = geometry.getAttribute('aAlpha');
    const sizeAttr = geometry.getAttribute('aSize');
    if (posAttr) posAttr.needsUpdate = true;
    if (alphaAttr) alphaAttr.needsUpdate = true;
    if (sizeAttr) sizeAttr.needsUpdate = true;
  }

  function frame(dt) {
    if (disposed) return false;
    if (running) {
      stepSimulation(dt);
      syncAttributes();
      updateFocalUniform();
      return true;
    }
    return false;
  }

  function updateStats() {
    updateFocalUniform();
    stats = {
      state: 'ready',
      demo: true,
      capacity,
      activeCount,
      emitted,
      simTimeS,
      running,
      reducedMotion,
      emitRate: params.emitRate,
      maxLifeS: params.maxLifeS,
      sources: params.sources,
      width0M: params.width0M,
      kw: params.kw,
      widthAt5s: params.widthAt5s,
      alphaAt2s: params.alphaAt2s,
      gamma: params.gamma,
      sinkMs: params.sinkMs,
      rho: params.rho,
      altitudeM: params.altitudeM,
      criteria: params.criteria,
      expectedActive: params.expectedActive,
      visualBackSpeedMps: VISUAL_BACK_SPEED_MPS,
      host: host.getStats(),
    };
    emit('ready', stats);
  }

  function setRunning(on) {
    if (disposed) return stats;
    const next = Boolean(on) && !reducedMotion;
    if (next === running) return stats;
    running = next;
    if (running) {
      host.setFrameCallback(frame);
    } else {
      host.setFrameCallback(null);
      host.requestRender();
    }
    updateStats();
    return stats;
  }

  function reset() {
    if (disposed) return stats;
    resetState();
    host.requestRender();
    updateStats();
    return stats;
  }

  function freezeAt(seconds) {
    if (disposed) return stats;
    running = false;
    host.setFrameCallback(null);
    resetState();
    const target = Math.max(
      0,
      Math.min(params.maxLifeS * 2, Number(seconds) || 0),
    );
    const steps = Math.max(0, Math.round(target / FIXED_STEP_S));
    for (let i = 0; i < steps; i += 1) stepSimulation(FIXED_STEP_S);
    syncAttributes();
    host.requestRender();
    updateStats();
    return stats;
  }

  function getStats() {
    return {
      ...stats,
      activeCount,
      emitted,
      simTimeS,
      running,
      host: host.getStats(),
    };
  }

  function pause() {
    host.pause();
  }

  function resume() {
    host.resume();
  }

  function dispose() {
    if (disposed) return { geometries: 0, materials: 0, textures: 0 };
    disposed = true;
    running = false;
    clearWorld();
    return host.dispose();
  }

  buildScene();
  resetState();
  if (reducedMotion) {
    freezeAt(4);
  } else {
    running = true;
    host.setFrameCallback(frame);
    updateStats();
  }

  return {
    setRunning,
    reset,
    freezeAt,
    pause,
    resume,
    dispose,
    resize: () => {
      const res = host.resize();
      updateFocalUniform();
      host.requestRender();
      return res;
    },
    getStats,
    get canvas() {
      return host.canvas;
    },
    get state() {
      return stats.state;
    },
  };
}

/**
 * 3D 姿态仪表舞台（three.js 动态加载块）。
 *
 * reported 模式：固定相机、由飞机姿态反向驱动「天地球 + 地平圈 + 俯仰梯」；
 * track 模式：隐藏天地球（无实测俯仰/坡度），只显示 3D 航向罗盘环 + HUD 读数。
 */
import {
  BackSide,
  BufferGeometry,
  CanvasTexture,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Mesh,
  Quaternion,
  ShaderMaterial,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  Vector3,
} from 'three';
import { createStageHost } from '../lab/stageKit.js';
import {
  DEFAULT_FOV_DEG,
  attitudeProjection,
  computeAttitude,
  headingTapeTicks,
  normalizeHeading,
  verticalSpeedAngleDeg,
} from './attitudeModel.js';

const R_SPHERE = 500;
const R_LADDER = 470;
const R_HORIZON = 460;
const COMPASS_RADIUS = 24;
const COMPASS_Z = -100;
const DEG2RAD = Math.PI / 180;

function makeCanvasLabel(text, color = '#e8f4ff') {
  const doc = globalThis.document;
  const canvas = doc.createElement('canvas');
  canvas.width = 128;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 128, 64);
    ctx.font = '700 40px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(text, 64, 34);
  }
  const texture = new CanvasTexture(canvas);
  const material = new SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
  });
  const sprite = new Sprite(material);
  sprite.scale.set(4.6, 2.3, 1);
  sprite.renderOrder = 30;
  return sprite;
}

function spherePosition(elevationDeg, azimuthDeg, radius) {
  const p = elevationDeg * DEG2RAD;
  const b = azimuthDeg * DEG2RAD;
  return new Vector3(
    Math.sin(b) * Math.cos(p) * radius,
    Math.sin(p) * radius,
    -Math.cos(b) * Math.cos(p) * radius,
  );
}

function buildLadderSegments(elevations, halfWidthDeg, radius) {
  const positions = [];
  for (const elevation of elevations) {
    const left = spherePosition(elevation, -halfWidthDeg, radius);
    const right = spherePosition(elevation, halfWidthDeg, radius);
    positions.push(left.x, left.y, left.z, right.x, right.y, right.z);
    // 两端短竖钩，强化俯仰梯读数方向。
    for (const sign of [-1, 1]) {
      const outer = spherePosition(elevation, sign * halfWidthDeg, radius);
      const hook = spherePosition(
        elevation + (elevation >= 0 ? -1.6 : 1.6),
        sign * halfWidthDeg,
        radius,
      );
      positions.push(outer.x, outer.y, outer.z, hook.x, hook.y, hook.z);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  return geometry;
}

/**
 * @param {{
 *   container: HTMLElement,
 *   reducedMotion?: boolean,
 *   onState?: (state: string, detail?: object) => void,
 * }} options
 */
export function createAttitude3dStage(options = {}) {
  const { container, reducedMotion = false, onState = null } = options;
  const doc = globalThis.document;
  const host = createStageHost({
    container,
    reducedMotion,
    controls: false,
    fovDeg: DEFAULT_FOV_DEG,
    onEvent: (name, detail) => emit(name, detail),
  });
  host.camera.position.set(0, 0, 0);
  host.camera.rotation.set(0, 0, 0);
  host.camera.near = 0.1;
  host.camera.far = 1500;
  host.camera.updateProjectionMatrix();
  host.camera.updateMatrixWorld(true);

  let worldGroup = null;
  let compassGroup = null;
  let hud = null;
  let attitude = computeAttitude({ mode: 'track' });
  let stateInput = { mode: 'track' };
  let disposed = false;
  let stats = { state: 'idle' };

  function emit(state, detail = {}) {
    if (typeof onState !== 'function') return;
    try {
      onState(state, detail);
    } catch {
      /* ignore */
    }
  }

  function buildScene() {
    // 天地球：本地 y<0 地面、y>0 天空，由 worldGroup 姿态反向旋转。
    const sphereMat = new ShaderMaterial({
      side: BackSide,
      depthTest: false,
      depthWrite: false,
      vertexShader: `
        varying vec3 vLocal;
        void main() {
          vLocal = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying vec3 vLocal;
        void main() {
          float y = normalize(vLocal).y;
          float t = smoothstep(-0.025, 0.025, y);
          vec3 skyLow = vec3(0.62, 0.80, 0.94);
          vec3 skyHigh = vec3(0.14, 0.45, 0.82);
          vec3 sky = mix(skyLow, skyHigh, clamp(y, 0.0, 1.0));
          vec3 groundLow = vec3(0.56, 0.41, 0.26);
          vec3 groundHigh = vec3(0.18, 0.13, 0.09);
          vec3 ground = mix(groundLow, groundHigh, clamp(-y, 0.0, 1.0));
          gl_FragColor = vec4(mix(ground, sky, t), 1.0);
        }
      `,
    });
    const sphere = new Mesh(new SphereGeometry(R_SPHERE, 40, 24), sphereMat);
    sphere.renderOrder = -10;
    sphere.frustumCulled = false;

    const horizonPositions = [];
    const N = 160;
    for (let i = 0; i < N; i += 1) {
      const a = (i / N) * Math.PI * 2;
      const b = ((i + 1) / N) * Math.PI * 2;
      horizonPositions.push(
        Math.sin(a) * R_HORIZON,
        0,
        -Math.cos(a) * R_HORIZON,
        Math.sin(b) * R_HORIZON,
        0,
        -Math.cos(b) * R_HORIZON,
      );
    }
    const horizonGeo = new BufferGeometry();
    horizonGeo.setAttribute(
      'position',
      new Float32BufferAttribute(horizonPositions, 3),
    );
    const horizon = new LineSegments(
      horizonGeo,
      new LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
      }),
    );
    horizon.renderOrder = 5;

    const majorLadder = new LineSegments(
      buildLadderSegments([-20, -10, 10, 20], 7.5, R_LADDER),
      new LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
      }),
    );
    majorLadder.renderOrder = 6;
    const minorLadder = new LineSegments(
      buildLadderSegments([-15, -5, 5, 15], 4.5, R_LADDER),
      new LineBasicMaterial({
        color: 0xd8ecff,
        transparent: true,
        opacity: 0.6,
        depthTest: false,
      }),
    );
    minorLadder.renderOrder = 6;

    worldGroup = new Group();
    worldGroup.name = 'attitude-world';
    worldGroup.add(sphere, horizon, majorLadder, minorLadder);
    host.scene.add(worldGroup);

    // 轨迹模式：3D 航向罗盘环（位于相机前方 z=-100 的 XY 平面）。
    compassGroup = new Group();
    compassGroup.name = 'attitude-compass';
    const ringPts = [];
    for (let i = 0; i < 96; i += 1) {
      const a = (i / 96) * Math.PI * 2;
      ringPts.push(
        new Vector3(
          Math.cos(a) * COMPASS_RADIUS,
          Math.sin(a) * COMPASS_RADIUS,
          COMPASS_Z,
        ),
      );
    }
    compassGroup.add(
      new LineLoop(
        new BufferGeometry().setFromPoints(ringPts),
        new LineBasicMaterial({
          color: 0x8cc8ff,
          transparent: true,
          opacity: 0.85,
          depthTest: false,
        }),
      ),
    );
    const tickPositions = [];
    for (let deg = 0; deg < 360; deg += 15) {
      const a = (deg - 90) * DEG2RAD;
      const inner =
        deg % 30 === 0 ? COMPASS_RADIUS - 2.2 : COMPASS_RADIUS - 1.2;
      tickPositions.push(
        Math.cos(a) * inner,
        Math.sin(a) * inner,
        COMPASS_Z,
        Math.cos(a) * COMPASS_RADIUS,
        Math.sin(a) * COMPASS_RADIUS,
        COMPASS_Z,
      );
    }
    const tickGeo = new BufferGeometry();
    tickGeo.setAttribute(
      'position',
      new Float32BufferAttribute(tickPositions, 3),
    );
    const ticks = new LineSegments(
      tickGeo,
      new LineBasicMaterial({
        color: 0xb9dcff,
        transparent: true,
        opacity: 0.75,
        depthTest: false,
      }),
    );
    compassGroup.add(ticks);
    const cardinals = [
      ['N', 0],
      ['E', 90],
      ['S', 180],
      ['W', 270],
    ];
    for (const [label, deg] of cardinals) {
      const sprite = makeCanvasLabel(
        label,
        label === 'N' ? '#ffd08a' : '#e8f4ff',
      );
      const a = (deg - 90) * DEG2RAD;
      sprite.position.set(
        Math.cos(a) * COMPASS_RADIUS * 0.78,
        Math.sin(a) * COMPASS_RADIUS * 0.78,
        COMPASS_Z + 1,
      );
      compassGroup.add(sprite);
    }
    const centerReticle = new Line(
      new BufferGeometry().setFromPoints([
        new Vector3(-3.4, 0, COMPASS_Z + 2),
        new Vector3(-1.0, 0, COMPASS_Z + 2),
        new Vector3(0, 1.1, COMPASS_Z + 2),
        new Vector3(1.0, 0, COMPASS_Z + 2),
        new Vector3(3.4, 0, COMPASS_Z + 2),
      ]),
      new LineBasicMaterial({ color: 0xffc163, depthTest: false }),
    );
    compassGroup.add(centerReticle);
    compassGroup.visible = false;
    host.scene.add(compassGroup);
  }

  function buildHud() {
    hud = doc.createElement('div');
    hud.className = 'tl-att-hud';
    hud.setAttribute('aria-hidden', 'true');
    hud.innerHTML = `
      <div class="tl-att-tape"><div class="tl-att-ticks"></div></div>
      <div class="tl-att-hdg"><b>HDG 000°</b></div>
      <svg class="tl-att-reticle" viewBox="0 0 200 120" aria-hidden="true">
        <path d="M18 68 H78 L86 62 H114 L122 68 H182" fill="none" stroke="#ffc163" stroke-width="3" stroke-linejoin="round"/>
        <path d="M100 58 V66" stroke="#ffc163" stroke-width="3"/>
        <circle cx="100" cy="68" r="2.6" fill="#ffc163"/>
      </svg>
      <div class="tl-att-vs">
        <span>VS fpm</span>
        <b class="tl-att-vs-value">0</b>
        <i class="tl-att-vs-needle"></i>
      </div>
      <div class="tl-att-readout">PITCH — · BANK 0° · FPA 0.0°</div>
      <div class="tl-att-mode" data-mode="track">轨迹模式 · 估算</div>
    `;
    container.appendChild(hud);
    hud._ticks = hud.querySelector('.tl-att-ticks');
    hud._hdg = hud.querySelector('.tl-att-hdg b');
    hud._vsValue = hud.querySelector('.tl-att-vs-value');
    hud._vsNeedle = hud.querySelector('.tl-att-vs-needle');
    hud._readout = hud.querySelector('.tl-att-readout');
    hud._mode = hud.querySelector('.tl-att-mode');
  }

  function updateHud() {
    if (!hud) return;
    const heading = attitude.headingDeg;
    if (hud._hdg) {
      hud._hdg.textContent = `HDG ${String(Math.round(heading) % 360).padStart(3, '0')}°`;
    }
    if (hud._ticks) {
      const ticks = headingTapeTicks(heading, { spanDeg: 70, stepDeg: 5 });
      const frag = doc.createDocumentFragment();
      for (const tick of ticks) {
        const el = doc.createElement('span');
        el.className = `tl-att-tick${tick.major ? ' is-major' : ''}`;
        el.style.left = `${tick.xPct}%`;
        el.textContent = tick.major ? tick.label.replace('°', '') : '';
        frag.appendChild(el);
      }
      hud._ticks.replaceChildren(frag);
    }
    if (hud._vsValue) {
      const fpm = attitude.vsFpm;
      hud._vsValue.textContent = `${fpm >= 0 ? '+' : ''}${Math.round(fpm)}`;
    }
    if (hud._vsNeedle) {
      hud._vsNeedle.style.transform = `rotate(${verticalSpeedAngleDeg(attitude.vsMps).toFixed(1)}deg)`;
    }
    if (hud._readout) {
      const pitchText = attitude.reported
        ? `${attitude.pitchDeg >= 0 ? '+' : ''}${attitude.pitchDeg.toFixed(0)}°`
        : '—';
      const bankText = `${attitude.bankDeg >= 0 ? '+' : ''}${attitude.bankDeg.toFixed(1)}°${attitude.bankDegEstimated ? ' 估' : ''}`;
      hud._readout.textContent = `PITCH ${pitchText} · BANK ${bankText} · FPA ${attitude.fpaDeg.toFixed(1)}°`;
    }
    if (hud._mode) {
      hud._mode.textContent = attitude.badge;
      hud._mode.dataset.mode = attitude.mode;
    }
  }

  const qPitch = new Quaternion();
  const qRoll = new Quaternion();
  const AXIS_X = new Vector3(1, 0, 0);
  const AXIS_Z = new Vector3(0, 0, 1);

  function applyAttitude() {
    if (!worldGroup || !compassGroup) return;
    if (attitude.reported) {
      worldGroup.visible = true;
      compassGroup.visible = false;
      qPitch.setFromAxisAngle(AXIS_X, -(attitude.pitchDeg || 0) * DEG2RAD);
      qRoll.setFromAxisAngle(AXIS_Z, (attitude.bankDeg || 0) * DEG2RAD);
      // 世界反向旋转：先俯仰 Rx(-θ)，再绕视轴滚转 Rz(φ)。
      worldGroup.quaternion.copy(qRoll).multiply(qPitch);
    } else {
      worldGroup.visible = false;
      compassGroup.visible = true;
      compassGroup.rotation.z = normalizeHeading(attitude.headingDeg) * DEG2RAD;
    }
    updateHud();
    host.requestRender();
  }

  function updateStats() {
    const { width, height } = host.getSize();
    const projection = attitudeProjection({
      heightPx: height,
      pitchDeg: attitude.reported ? attitude.pitchDeg : 0,
      bankDeg: attitude.reported ? attitude.bankDeg : 0,
      fovDeg: DEFAULT_FOV_DEG,
    });
    stats = {
      state: 'ready',
      attitude,
      projection: {
        canvasCss: { width, height },
        ...projection,
      },
      host: host.getStats(),
      mode: attitude.mode,
      reported: attitude.reported,
      showHorizon: attitude.reported,
    };
    emit('ready', stats);
  }

  /**
   * @param {{mode?: 'track'|'reported', pitchDeg?: number, bankDeg?: number,
   *   headingDeg?: number, vsMps?: number, gsMps?: number,
   *   turnRateDegPerSec?: number, altitudeM?: number|null}} input
   */
  function setAttitude(input = {}) {
    if (disposed) return stats;
    stateInput = { ...stateInput, ...input };
    attitude = computeAttitude(stateInput);
    applyAttitude();
    updateStats();
    return stats;
  }

  function getStats() {
    return { ...stats, host: host.getStats() };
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
    if (hud && hud.parentNode) hud.parentNode.removeChild(hud);
    hud = null;
    worldGroup = null;
    compassGroup = null;
    return host.dispose();
  }

  buildScene();
  buildHud();
  applyAttitude();
  updateStats();

  return {
    setAttitude,
    pause,
    resume,
    dispose,
    resize: () => {
      const resized = host.resize();
      updateStats();
      host.requestRender();
      return resized;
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

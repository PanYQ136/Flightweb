/**
 * 航迹回放 / 进近剖面 3D 舞台（three.js 动态加载块）。
 *
 * 水平使用真实米制 ENU，垂直显示 = V·(alt − altMin)；管状航迹按爬升/平飞/下降
 * 分段着色，落线 + 游标球体展示时间游标位置，所有读数仍为真实高度/升降率。
 */
import {
  BufferGeometry,
  CatmullRomCurve3,
  Color,
  Float32BufferAttribute,
  GridHelper,
  Group,
  Line,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  SphereGeometry,
  TubeGeometry,
  Vector3,
} from 'three';
import { createStageHost } from '../lab/stageKit.js';
import { disposeObject3D } from '../flightCardModel/dispose.js';
import {
  DEFAULT_VERTICAL_SCALE,
  PHASE_COLORS,
  VERTICAL_SCALES,
  analyzeTrack,
  sampleTrackAt,
} from './trackAnalysis.js';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * @param {{
 *   container: HTMLElement,
 *   reducedMotion?: boolean,
 *   onState?: (state: string, detail?: object) => void,
 * }} options
 */
export function createTrack3dStage(options = {}) {
  const { container, reducedMotion = false, onState = null } = options;
  const host = createStageHost({
    container,
    reducedMotion,
    controls: true,
    onEvent: (name, detail) => emit(name, detail),
  });

  let world = null;
  let rawPath = [];
  let analysis = null;
  let verticalScale = DEFAULT_VERTICAL_SCALE;
  let cursorT = null;
  let cursorSample = null;
  let tubeRadiusM = 100;
  let disposer = null;
  let stats = { state: 'idle', notice: null, source: 'demo' };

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
    disposer = null;
  }

  function updateStats(extra = {}) {
    stats = {
      state: analysis && !analysis.empty ? 'ready' : 'error',
      verticalScale,
      rawPointCount: Array.isArray(rawPath) ? rawPath.length : 0,
      pointCount: analysis ? analysis.points.length : 0,
      durationS: analysis ? analysis.durationS : 0,
      totalDistanceM: analysis ? analysis.totalDistanceM : 0,
      minAltM: analysis ? analysis.minAltM : 0,
      maxAltM: analysis ? analysis.maxAltM : 0,
      displayHeightM: analysis ? analysis.displayHeightM : 0,
      phases: analysis ? { ...analysis.phases } : null,
      bounds: analysis ? analysis.bounds : null,
      tubeRadiusM,
      cursor: cursorSample
        ? {
            t: cursorSample.t,
            x: cursorSample.x,
            y: cursorSample.y,
            z: cursorSample.z,
            altM: cursorSample.altM,
            vsFpm: cursorSample.vsFpm,
            phase: cursorSample.phase,
            index: cursorSample.index,
          }
        : null,
      source: 'demo',
      notice: null,
      ...extra,
    };
  }

  function rebuild() {
    clearWorld();
    cursorSample = null;
    analysis = analyzeTrack(rawPath, { verticalScale });
    if (analysis.empty) {
      stats = {
        state: 'error',
        notice: '轨迹点不足（至少需要 2 个有效点）',
        source: 'demo',
        verticalScale,
      };
      emit('error', { reason: stats.notice });
      host.requestRender();
      return;
    }
    const pts = analysis.points;
    const b = analysis.bounds;
    const group = new Group();
    group.name = 'track-world';

    const spanXZ = Math.hypot(b.width, b.length);
    const center = new Vector3(
      (b.minX + b.maxX) / 2,
      Math.max(0, b.height * 0.35),
      (b.minZ + b.maxZ) / 2,
    );
    const radius = Math.max(500, Math.hypot(spanXZ, b.height) / 2);
    tubeRadiusM = clamp(radius * 0.01, 50, 800);

    const gridSize = Math.max(1000, spanXZ * 1.15);
    const grid = new GridHelper(gridSize, 18, 0x2a526b, 0x163040);
    grid.position.set(center.x, 0, center.z);
    group.add(grid);

    // 地面参考薄面，增强高度差的视觉参照。
    const basePlane = new Mesh(
      new PlaneGeometry(gridSize, gridSize),
      new MeshBasicMaterial({
        color: 0x06111a,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
      }),
    );
    basePlane.rotation.x = -Math.PI / 2;
    basePlane.position.set(center.x, -2, center.z);
    group.add(basePlane);

    const vecs = pts.map((p) => new Vector3(p.x, p.y, p.z));
    if (vecs.length >= 2) {
      const curve = new CatmullRomCurve3(vecs, false, 'centripetal', 0.5);
      const tubularSegments = Math.max(8, (pts.length - 1) * 3);
      const radialSegments = 6;
      const tube = new TubeGeometry(
        curve,
        tubularSegments,
        tubeRadiusM,
        radialSegments,
        false,
      );
      // 按管段映射到最接近的原始样点阶段，写入顶点色。
      const colors = new Float32Array(tube.attributes.position.count * 3);
      const tmp = new Color();
      for (let i = 0; i <= tubularSegments; i += 1) {
        const frac = i / tubularSegments;
        const sIdx = Math.min(
          pts.length - 1,
          Math.max(0, Math.floor(frac * (pts.length - 1))),
        );
        const phase = pts[sIdx].phase;
        tmp.setHex(PHASE_COLORS[phase] || PHASE_COLORS.level);
        for (let j = 0; j <= radialSegments; j += 1) {
          const vi = i * (radialSegments + 1) + j;
          colors[vi * 3] = tmp.r;
          colors[vi * 3 + 1] = tmp.g;
          colors[vi * 3 + 2] = tmp.b;
        }
      }
      tube.setAttribute('color', new Float32BufferAttribute(colors, 3));
      const tubeMesh = new Mesh(
        tube,
        new MeshStandardMaterial({
          vertexColors: true,
          roughness: 0.48,
          metalness: 0.08,
          emissive: 0x08131c,
          emissiveIntensity: 0.4,
        }),
      );
      tubeMesh.name = 'track-tube';
      group.add(tubeMesh);
    }

    // 垂直落线（每隔约 16 个样点一根 + 首尾）。
    const dropPositions = [];
    const stride = Math.max(1, Math.round((pts.length - 1) / 16));
    for (let i = 0; i < pts.length; i += 1) {
      if (i !== 0 && i !== pts.length - 1 && i % stride !== 0) continue;
      const p = pts[i];
      dropPositions.push(p.x, p.y, p.z, p.x, 0, p.z);
    }
    const dropGeo = new BufferGeometry();
    dropGeo.setAttribute(
      'position',
      new Float32BufferAttribute(dropPositions, 3),
    );
    group.add(
      new LineSegments(
        dropGeo,
        new LineBasicMaterial({
          color: 0x6ba7c9,
          transparent: true,
          opacity: 0.36,
        }),
      ),
    );

    const markerRadius = Math.max(tubeRadiusM * 2.2, radius * 0.02);
    const marker = new Mesh(
      new SphereGeometry(markerRadius, 18, 12),
      new MeshBasicMaterial({ color: 0xffffff }),
    );
    marker.name = 'track-cursor';
    const dropGeoLine = new BufferGeometry();
    dropGeoLine.setAttribute(
      'position',
      new Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3),
    );
    const dropLine = new Line(
      dropGeoLine,
      new LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.65,
      }),
    );
    group.add(marker, dropLine);
    disposer = { marker, dropLine, markerRadius };

    world = group;
    host.scene.add(group);
    host.fitSphere({
      center,
      radius: radius * 1.08,
      direction: new Vector3(1.0, 0.58, 1.1),
    });

    const startT = pts[0].t;
    const endT = pts[pts.length - 1].t;
    if (cursorT == null) cursorT = startT;
    cursorT = clamp(cursorT, startT, endT);
    updateStats();
    applyCursor(cursorT);
    emit('ready', stats);
    host.requestRender();
  }

  function applyCursor(t) {
    if (!analysis || analysis.empty) return null;
    const sample = sampleTrackAt(analysis, t);
    if (!sample) return null;
    cursorSample = sample;
    if (world && disposer) {
      disposer.marker.position.set(sample.x, sample.y, sample.z);
      const attr = disposer.dropLine.geometry.getAttribute('position');
      if (attr) {
        attr.setXYZ(0, sample.x, 0, sample.z);
        attr.setXYZ(1, sample.x, sample.y, sample.z);
        attr.needsUpdate = true;
      }
    }
    updateStats();
    host.requestRender();
    return sample;
  }

  /**
   * @param {Array} path 原始 path
   * @param {{verticalScale?: number, cursorT?: number}} [opts]
   */
  function setData(path, opts = {}) {
    rawPath = Array.isArray(path) ? path : [];
    if (VERTICAL_SCALES.includes(opts.verticalScale)) {
      verticalScale = opts.verticalScale;
    }
    cursorT = Number.isFinite(opts.cursorT) ? opts.cursorT : null;
    rebuild();
    return stats;
  }

  function setVerticalScale(scale) {
    if (!VERTICAL_SCALES.includes(scale) || scale === verticalScale) {
      return stats;
    }
    const preserveT = cursorSample ? cursorSample.t : cursorT;
    verticalScale = scale;
    rebuild();
    if (Number.isFinite(preserveT)) setCursor(preserveT);
    return stats;
  }

  function setCursor(t) {
    if (!Number.isFinite(t)) return null;
    cursorT = t;
    return applyCursor(t);
  }

  function getStats() {
    return {
      ...stats,
      host: host.getStats(),
      canvas: { width: host.canvas.width, height: host.canvas.height },
    };
  }

  function pause() {
    host.pause();
  }

  function resume() {
    host.resume();
  }

  function dispose() {
    clearWorld();
    return host.dispose();
  }

  return {
    setData,
    setVerticalScale,
    setCursor,
    pause,
    resume,
    dispose,
    resize: host.resize,
    getStats,
    get canvas() {
      return host.canvas;
    },
    get state() {
      return stats.state;
    },
  };
}

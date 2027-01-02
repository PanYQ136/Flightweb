/**
 * 机场局部 3D 舞台（three.js 动态加载块）。
 *
 * 只渲染真实 ground 数据（或面板显式标注的 DEMO 数据）：跑道/铺装按服务端多边形
 * 三角化，跑道两端编号用 Sprite 标签，风向箭头按来向 +180° 指向去向。
 */
import {
  ArrowHelper,
  BufferGeometry,
  CanvasTexture,
  CircleGeometry,
  DoubleSide,
  GridHelper,
  Group,
  Line,
  LineBasicMaterial,
  LineLoop,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Path,
  Shape,
  ShapeGeometry,
  Sprite,
  SpriteMaterial,
  Vector3,
} from 'three';
import { createStageHost } from '../lab/stageKit.js';
import { disposeObject3D } from '../flightCardModel/dispose.js';
import {
  LABEL_Y,
  PAVEMENT_Y,
  RUNWAY_Y,
  buildAirportSceneData,
  windArrowFromMetar,
} from './airportLayout.js';

function decimateRing(points, max = 240) {
  if (!Array.isArray(points) || points.length <= max) return points || [];
  const out = [];
  const stride = points.length / max;
  for (let i = 0; i < max; i += 1) out.push(points[Math.floor(i * stride)]);
  return out;
}

function makeLabelSprite(text, { heightM, color = '#e8f4ff' } = {}) {
  const doc = globalThis.document;
  const canvas = doc.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(7, 14, 24, 0.82)';
    ctx.strokeStyle = 'rgba(126, 190, 255, 0.7)';
    ctx.lineWidth = 3;
    const r = 18;
    ctx.beginPath();
    ctx.roundRect(4, 22, 248, 84, r);
    ctx.fill();
    ctx.stroke();
    ctx.font = '600 46px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(String(text), 128, 65);
  }
  const texture = new CanvasTexture(canvas);
  const material = new SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
  });
  const sprite = new Sprite(material);
  const h = Math.max(1, heightM);
  sprite.scale.set(h * 2, h, 1);
  sprite.renderOrder = 20;
  return sprite;
}

function shapeFromLocalRing(ring) {
  const pts = decimateRing(ring);
  if (pts.length < 3) return null;
  const shape = new Shape();
  pts.forEach(([x, z], i) => {
    // Shape 平面坐标 (sx, sy) 经 rotateX(-90°) 后映射为世界 (sx, 0, -sy)，
    // 因此 sy = -z 才能落在局部 ENU 的 z 上。
    if (i === 0) shape.moveTo(x, -z);
    else shape.lineTo(x, -z);
  });
  shape.closePath();
  return shape;
}

/**
 * @param {{
 *   container: HTMLElement,
 *   reducedMotion?: boolean,
 *   onState?: (state: string, detail?: object) => void,
 * }} options
 */
export function createAirport3dStage(options = {}) {
  const { container, reducedMotion = false, onState = null } = options;
  const host = createStageHost({
    container,
    reducedMotion,
    controls: true,
    onEvent: (name, detail) => emit(name, detail),
  });

  let world = null;
  let stats = emptyStats();
  let disposed = false;

  function emit(state, detail = {}) {
    if (typeof onState !== 'function') return;
    try {
      onState(state, detail);
    } catch {
      /* ignore */
    }
  }

  function emptyStats() {
    return {
      state: 'idle',
      runways: 0,
      pavements: 0,
      radiusM: 0,
      wind: null,
      source: null,
      labels: [],
      notice: null,
    };
  }

  function clearWorld() {
    if (!world) return;
    host.scene.remove(world);
    disposeObject3D(world);
    world = null;
  }

  function windLabelText(wind) {
    if (!wind) return '—';
    return `${Math.round(wind.fromDeg)}° / ${Math.round(wind.speedKt)} kt`;
  }

  /**
   * @param {{
   *   ground: object,
   *   wind?: {fromDeg?: number, speedKt?: number}|null,
   *   source?: 'live'|'demo',
   *   notice?: string,
   * }} input
   */
  function setData(input = {}) {
    if (disposed) return null;
    clearWorld();
    const sceneData = buildAirportSceneData(input.ground || {});
    if (sceneData.empty) {
      stats = {
        ...emptyStats(),
        state: 'error',
        source: input.source || null,
        notice: input.notice || '该机场暂无可用地面数据',
      };
      emit('error', { reason: stats.notice });
      host.requestRender();
      return stats;
    }
    const group = new Group();
    group.name = 'airport-world';
    const radius = Math.max(500, sceneData.radiusM);
    const labelHeight = Math.max(70, radius * 0.11);

    // 地面底板与参考网格：让跑道/铺装与留白有空间参照。
    const groundDisc = new Mesh(
      new CircleGeometry(radius * 1.5, 48),
      new MeshBasicMaterial({
        color: 0x07131d,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
      }),
    );
    groundDisc.rotation.x = -Math.PI / 2;
    groundDisc.position.y = -2;
    group.add(groundDisc);
    const grid = new GridHelper(radius * 2.6, 26, 0x23465d, 0x142c3d);
    grid.position.y = 0;
    group.add(grid);

    // 铺装（含孔洞）：服务端 original points 是 [lon,lat]。
    for (const patch of sceneData.pavements) {
      const shape = shapeFromLocalRing(patch.outer);
      if (!shape) continue;
      for (const holeRing of patch.holes) {
        const holePts = decimateRing(holeRing);
        if (holePts.length < 3) continue;
        const hole = new Path();
        holePts.forEach(([x, z], i) => {
          if (i === 0) hole.moveTo(x, -z);
          else hole.lineTo(x, -z);
        });
        hole.closePath();
        shape.holes.push(hole);
      }
      const geometry = new ShapeGeometry(shape);
      geometry.rotateX(-Math.PI / 2);
      const mesh = new Mesh(
        geometry,
        new MeshStandardMaterial({
          color: 0x22384a,
          roughness: 0.95,
          metalness: 0,
          transparent: true,
          opacity: 0.92,
          side: DoubleSide,
        }),
      );
      mesh.position.y = PAVEMENT_Y;
      group.add(mesh);
      const loopPts = decimateRing(patch.outer).map(
        ([x, z]) => new Vector3(x, PAVEMENT_Y + 0.06, z),
      );
      const loop = new LineLoop(
        new BufferGeometry().setFromPoints(loopPts),
        new LineBasicMaterial({
          color: 0x3c6a86,
          transparent: true,
          opacity: 0.75,
        }),
      );
      group.add(loop);
    }

    // 跑道 + 轮廓 + 两端编号。
    const labels = [];
    for (const rwy of sceneData.runways) {
      const shape = shapeFromLocalRing(rwy.corners);
      if (!shape) continue;
      const geometry = new ShapeGeometry(shape);
      geometry.rotateX(-Math.PI / 2);
      const mesh = new Mesh(
        geometry,
        new MeshStandardMaterial({
          color: 0x566272,
          roughness: 0.9,
          metalness: 0,
          side: DoubleSide,
        }),
      );
      mesh.position.y = RUNWAY_Y;
      group.add(mesh);
      const corners = decimateRing(rwy.corners, 64).map(
        ([x, z]) => new Vector3(x, RUNWAY_Y + 0.08, z),
      );
      group.add(
        new LineLoop(
          new BufferGeometry().setFromPoints(corners),
          new LineBasicMaterial({
            color: 0x9ecbff,
            transparent: true,
            opacity: 0.85,
          }),
        ),
      );
      const [cx, cz] = rwy.center;
      const rad = (rwy.headingDeg * Math.PI) / 180;
      const dir = new Vector3(Math.sin(rad), 0, -Math.cos(rad));
      const half = Math.max(100, rwy.lengthM || rwy.lengthComputedM) / 2;
      const center = new Vector3(cx, RUNWAY_Y + LABEL_Y, cz);
      const start = center.clone().addScaledVector(dir, -half);
      const end = center.clone().addScaledVector(dir, half);
      // 中心线虚线：整体一段白线提升跑道方向可读性。
      group.add(
        new Line(
          new BufferGeometry().setFromPoints([
            start.clone().setY(RUNWAY_Y + 0.12),
            end.clone().setY(RUNWAY_Y + 0.12),
          ]),
          new LineBasicMaterial({
            color: 0xdcecff,
            transparent: true,
            opacity: 0.55,
          }),
        ),
      );
      const nameA = rwy.idents[0] || rwy.ident;
      const nameB = rwy.idents[1] || rwy.ident;
      const spriteA = makeLabelSprite(nameA, { heightM: labelHeight });
      spriteA.position.copy(start).setY(RUNWAY_Y + labelHeight * 1.1);
      const spriteB = makeLabelSprite(nameB, { heightM: labelHeight });
      spriteB.position.copy(end).setY(RUNWAY_Y + labelHeight * 1.1);
      group.add(spriteA, spriteB);
      labels.push(nameA, nameB);
    }

    // 北向标记。
    const northY = Math.max(60, radius * 0.08);
    const north = makeLabelSprite('N', {
      heightM: labelHeight * 0.8,
      color: '#9ecbff',
    });
    north.position.set(0, northY, -radius * 1.05);
    group.add(north);
    group.add(
      new Line(
        new BufferGeometry().setFromPoints([
          new Vector3(0, 6, -radius * 0.94),
          new Vector3(0, 6, -radius * 1.12),
        ]),
        new LineBasicMaterial({
          color: 0x9ecbff,
          opacity: 0.8,
          transparent: true,
        }),
      ),
    );

    // 风向箭头（真实 METAR 风向/风速；无风数据时不画）。
    let windStats = null;
    const windIn = input.wind;
    const hasWind =
      windIn &&
      Number.isFinite(Number(windIn.fromDeg)) &&
      Number.isFinite(Number(windIn.speedKt));
    if (hasWind) {
      const wind = windArrowFromMetar(
        Number(windIn.fromDeg),
        Number(windIn.speedKt),
        { maxLengthM: radius * 0.55 },
      );
      const origin = new Vector3(-radius * 0.46, 30, radius * 0.42);
      const dir = new Vector3(wind.dirX, 0, wind.dirZ);
      const arrow = new ArrowHelper(
        dir,
        origin,
        wind.lengthM,
        0x59d2ff,
        Math.max(40, wind.lengthM * 0.28),
        Math.max(24, wind.lengthM * 0.17),
      );
      arrow.line.material.transparent = true;
      arrow.line.material.opacity = 0.95;
      group.add(arrow);
      const sprite = makeLabelSprite(`风 ${windLabelText(wind)}`, {
        heightM: labelHeight * 0.78,
        color: '#bde9ff',
      });
      sprite.position.copy(origin).add(new Vector3(0, labelHeight * 1.25, 0));
      group.add(sprite);
      windStats = {
        fromDeg: wind.fromDeg,
        toDeg: wind.toDeg,
        speedKt: wind.speedKt,
        speedMs: wind.speedMs,
        lengthM: wind.lengthM,
        dirX: wind.dirX,
        dirZ: wind.dirZ,
      };
    }

    world = group;
    host.scene.add(group);
    const center = sceneData.bbox
      ? new Vector3(sceneData.bbox.centerX, 0, sceneData.bbox.centerZ)
      : new Vector3(0, 0, 0);
    host.fitSphere({
      center,
      radius: radius * 1.08,
      direction: new Vector3(0.85, 0.95, 0.9),
    });

    stats = {
      state: 'ready',
      runways: sceneData.runways.length,
      pavements: sceneData.pavements.length,
      radiusM: radius,
      bboxM: sceneData.bbox
        ? { width: sceneData.bbox.width, depth: sceneData.bbox.depth }
        : null,
      origin: sceneData.origin,
      runwayHeadings: sceneData.runways.map((r) => r.headingDeg),
      labels,
      wind: windStats,
      source: input.source || null,
      notice: input.notice || null,
    };
    emit('ready', stats);
    host.requestRender();
    return stats;
  }

  function getStats() {
    return {
      ...stats,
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
    clearWorld();
    return host.dispose();
  }

  return {
    setData,
    pause,
    resume,
    dispose,
    getStats,
    resize: host.resize,
    get canvas() {
      return host.canvas;
    },
    get state() {
      return stats.state;
    },
  };
}

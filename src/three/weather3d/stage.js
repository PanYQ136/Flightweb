/**
 * 台风 / 云顶 / 风切变 3D 舞台（three.js 动态加载块）。
 *
 * 全部几何均为 DEMO 参数化示意（Holland 涡旋 + 亮温→云顶高度 + 三层风切变），
 * 面板必须在视口内显示 DEMO 徽标；不把参数化结构伪装成实测/官方预报。
 */
import {
  BufferGeometry,
  CircleGeometry,
  Color,
  ConeGeometry,
  DoubleSide,
  Float32BufferAttribute,
  GridHelper,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  Quaternion,
  RingGeometry,
  Vector3,
} from 'three';
import { createStageHost } from '../lab/stageKit.js';
import { disposeObject3D } from '../flightCardModel/dispose.js';
import {
  computeShearProfile,
  defaultShearLayers,
  demoCloudPuffs,
  demoStorm,
  eyeRadiusKm,
  windVectorAt,
} from './weatherModel.js';

const VERT_EXAG = 2.2;
const DEG2RAD = Math.PI / 180;
const Y_AXIS = new Vector3(0, 1, 0);

/**
 * @param {{
 *   container: HTMLElement,
 *   reducedMotion?: boolean,
 *   onState?: (state: string, detail?: object) => void,
 * }} options
 */
export function createWeather3dStage(options = {}) {
  const { container, reducedMotion = false, onState = null } = options;
  const host = createStageHost({
    container,
    reducedMotion,
    controls: true,
    onEvent: (name, detail) => emit(name, detail),
  });

  let world = null;
  let cloudGroup = null;
  let windGroup = null;
  let shearGroup = null;
  let stats = { state: 'idle', demo: true };
  let layers = { wind: true, cloud: true, shear: true };
  let disposed = false;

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
    cloudGroup = null;
    windGroup = null;
    shearGroup = null;
  }

  function buildWindArrows(group, params, hemisphere, rmaxKm) {
    const radii = [1.25, 2.0, 3.2];
    const arrows = [];
    for (const rMul of radii) {
      const rKm = rmaxKm * rMul;
      for (let k = 0; k < 12; k += 1) {
        const az = (k / 12) * Math.PI * 2;
        const wind = windVectorAt(rKm, az, params, hemisphere);
        arrows.push({ rKm, az, wind });
      }
    }
    const shaftPositions = [];
    const coneGeo = new ConeGeometry(0.62, 2.4, 6);
    const coneMat = new MeshStandardMaterial({
      color: 0x6fd6ff,
      emissive: 0x0d3c55,
      emissiveIntensity: 0.4,
      roughness: 0.5,
    });
    const cones = new InstancedMesh(coneGeo, coneMat, arrows.length);
    const dir = new Vector3();
    const pos = new Vector3();
    const q = new Quaternion();
    const mat4 = new Matrix4();
    arrows.forEach((item, i) => {
      const speedNorm = Math.min(
        1.6,
        item.wind.speed / Math.max(1, params.vmaxMs),
      );
      const lenKm = 3.2 + speedNorm * 7.5;
      const x = Math.sin(item.az) * item.rKm;
      const z = -Math.cos(item.az) * item.rKm;
      pos.set(x, 0.6, z);
      dir.set(item.wind.east, 0, -item.wind.north);
      if (dir.lengthSq() < 1e-8) dir.set(1, 0, 0);
      dir.normalize();
      const end = pos.clone().addScaledVector(dir, lenKm);
      shaftPositions.push(pos.x, pos.y, pos.z, end.x, end.y, end.z);
      q.setFromUnitVectors(Y_AXIS, dir);
      const center = pos.clone().addScaledVector(dir, lenKm + 1.2);
      mat4.compose(center, q, new Vector3(1, 1, 1));
      cones.setMatrixAt(i, mat4);
    });
    cones.instanceMatrix.needsUpdate = true;
    cones.frustumCulled = false;
    const shaftGeo = new BufferGeometry();
    shaftGeo.setAttribute(
      'position',
      new Float32BufferAttribute(shaftPositions, 3),
    );
    const shafts = new LineSegments(
      shaftGeo,
      new LineBasicMaterial({
        color: 0x8edbff,
        transparent: true,
        opacity: 0.78,
      }),
    );
    group.add(shafts, cones);
    return arrows.length;
  }

  /**
   * @param {{storm?: object, layers?: {wind?:boolean, cloud?:boolean, shear?:boolean}}} [input]
   */
  function setData(input = {}) {
    if (disposed) return stats;
    clearWorld();
    const storm =
      input.storm && typeof input.storm === 'object'
        ? input.storm
        : demoStorm();
    const params = storm.params || demoStorm().params;
    const hemisphere = storm.hemisphere === 'S' ? 'S' : 'N';
    const rmaxKm = params.rmaxKm;
    const eyeR = eyeRadiusKm(rmaxKm);
    const puffs = demoCloudPuffs(520, params);
    if (input.layers && typeof input.layers === 'object') {
      layers = { ...layers, ...input.layers };
    }

    const group = new Group();
    group.name = 'weather-world';

    const ocean = new Mesh(
      new CircleGeometry(rmaxKm * 6.4, 64),
      new MeshBasicMaterial({
        color: 0x071e2c,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
      }),
    );
    ocean.rotation.x = -Math.PI / 2;
    ocean.position.y = -0.5;
    group.add(ocean);
    const grid = new GridHelper(rmaxKm * 11, 22, 0x1d4a63, 0x123347);
    grid.position.y = 0;
    group.add(grid);

    // 眼区标记环。
    const eyeRing = new Mesh(
      new RingGeometry(eyeR * 0.88, eyeR * 1.05, 48),
      new MeshBasicMaterial({
        color: 0x91e3ff,
        transparent: true,
        opacity: 0.55,
        side: DoubleSide,
      }),
    );
    eyeRing.rotation.x = -Math.PI / 2;
    eyeRing.position.y = 0.15;
    group.add(eyeRing);
    const eyeLoopPts = [];
    for (let i = 0; i < 64; i += 1) {
      const a = (i / 64) * Math.PI * 2;
      eyeLoopPts.push(
        new Vector3(Math.cos(a) * eyeR, 0.35, Math.sin(a) * eyeR),
      );
    }
    const eyeLoop = new LineLoop(
      new BufferGeometry().setFromPoints(eyeLoopPts),
      new LineBasicMaterial({
        color: 0xa9ecff,
        transparent: true,
        opacity: 0.85,
      }),
    );
    group.add(eyeLoop);

    // 云顶/眼墙：InstancedMesh 低模球团，颜色随高度变化。
    cloudGroup = new Group();
    cloudGroup.name = 'weather-clouds';
    const puffGeo = new IcosahedronGeometry(1, 0);
    const puffMat = new MeshStandardMaterial({
      color: 0xffffff,
      roughness: 1,
      metalness: 0,
      flatShading: true,
      transparent: true,
      opacity: 0.88,
    });
    const clouds = new InstancedMesh(puffGeo, puffMat, puffs.length);
    const dummy = new Object3D();
    const colorLow = new Color(0x8397ad);
    const colorHigh = new Color(0xf5faff);
    const tmpColor = new Color();
    let maxCloudTopKm = 0;
    let minCloudTopKm = Infinity;
    puffs.forEach((puff, i) => {
      const base = puff.scale * rmaxKm * 0.12;
      const hKm = heightKmClamped(puff.heightKm);
      if (hKm > maxCloudTopKm) maxCloudTopKm = hKm;
      if (hKm < minCloudTopKm) minCloudTopKm = hKm;
      const x = Math.sin(puff.azimuthRad) * puff.rKm;
      const z = -Math.cos(puff.azimuthRad) * puff.rKm;
      const y = hKm * VERT_EXAG * 0.78;
      dummy.position.set(x, y, z);
      dummy.rotation.set(puff.scale * 2.1, puff.azimuthRad, puff.scale * 1.3);
      dummy.scale.set(
        base * (puff.eyeWall ? 1.08 : 1),
        base * VERT_EXAG * 0.56,
        base,
      );
      dummy.updateMatrix();
      clouds.setMatrixAt(i, dummy.matrix);
      tmpColor.copy(colorLow).lerp(colorHigh, Math.min(1, hKm / 14));
      clouds.setColorAt(i, tmpColor);
    });
    clouds.instanceMatrix.needsUpdate = true;
    if (clouds.instanceColor) clouds.instanceColor.needsUpdate = true;
    clouds.frustumCulled = false;
    cloudGroup.add(clouds);
    group.add(cloudGroup);

    // 风场箭头。
    windGroup = new Group();
    windGroup.name = 'weather-wind';
    const windCount = buildWindArrows(windGroup, params, hemisphere, rmaxKm);
    group.add(windGroup);

    // 风切变三层高度环。
    shearGroup = new Group();
    shearGroup.name = 'weather-shear';
    const layerDefs = defaultShearLayers();
    const ringColors = [0x6fe3c4, 0x7cc4ff, 0xffc36b];
    layerDefs.forEach((layer, idx) => {
      const pts = [];
      const radius = rmaxKm * 5.2;
      for (let i = 0; i < 96; i += 1) {
        const a = (i / 96) * Math.PI * 2;
        pts.push(
          new Vector3(
            Math.cos(a) * radius,
            layer.altKm * VERT_EXAG,
            Math.sin(a) * radius,
          ),
        );
      }
      const ring = new LineLoop(
        new BufferGeometry().setFromPoints(pts),
        new LineBasicMaterial({
          color: ringColors[idx % ringColors.length],
          transparent: true,
          opacity: 0.45,
          depthWrite: false,
        }),
      );
      shearGroup.add(ring);
    });
    group.add(shearGroup);

    cloudGroup.visible = layers.cloud !== false;
    windGroup.visible = layers.wind !== false;
    shearGroup.visible = layers.shear !== false;

    world = group;
    host.scene.add(group);
    host.fitSphere({
      center: new Vector3(0, 6, 0),
      radius: rmaxKm * 5.6,
      direction: new Vector3(1.0, 0.78, 1.0),
    });

    const shear = computeShearProfile();
    const cardinal = ['N', 'E', 'S', 'W'].map((name, idx) => {
      const wind = windVectorAt(rmaxKm, idx * 90 * DEG2RAD, params, hemisphere);
      return {
        name,
        azimuthDeg: idx * 90,
        east: Number(wind.east.toFixed(3)),
        north: Number(wind.north.toFixed(3)),
      };
    });
    stats = {
      state: 'ready',
      demo: true,
      stormName: storm.name || 'DEMO 台风',
      hemisphere,
      params: { ...params },
      eyeRadiusKm: eyeR,
      eyeRadiusRatio: eyeR / rmaxKm,
      puffCount: puffs.length,
      maxCloudTopKm,
      minCloudTopKm: Number.isFinite(minCloudTopKm) ? minCloudTopKm : 0,
      windCount,
      cardinal,
      shear,
      layers: { ...layers },
      verticalExaggeration: VERT_EXAG,
      boundsRadiusKm: rmaxKm * 5.6,
      host: host.getStats(),
    };
    emit('ready', stats);
    host.requestRender();
    return stats;
  }

  function heightKmClamped(h) {
    const v = Number(h);
    if (!Number.isFinite(v)) return 0;
    return Math.min(16, Math.max(0, v));
  }

  function setLayers(next = {}) {
    layers = { ...layers, ...next };
    if (cloudGroup) cloudGroup.visible = layers.cloud !== false;
    if (windGroup) windGroup.visible = layers.wind !== false;
    if (shearGroup) shearGroup.visible = layers.shear !== false;
    stats = { ...stats, layers: { ...layers } };
    host.requestRender();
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
    clearWorld();
    return host.dispose();
  }

  setData({});
  return {
    setData,
    setLayers,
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

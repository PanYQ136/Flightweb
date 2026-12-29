/**
 * GLB 快照与差异比较工具（2026-12-29 自 tools/asset-opt/_common.mjs 按职责拆出）。
 *
 * 覆盖：stableJson（稳定序列化）、snapshotGlbJson（GLB 结构快照）、
 * diffGlbSnapshots（快照差异）、diffGlbSemanticJson（语义差异）。
 * _common.mjs 以原名再导出，tools/asset-opt/* 调用方无需改动。
 */
export function stableJson(val) {
  if (Array.isArray(val)) return '[' + val.map(stableJson).join(',') + ']';
  if (val && typeof val === 'object') {
    return '{' + Object.keys(val).sort().map((k) => JSON.stringify(k) + ':' + stableJson(val[k])).join(',') + '}';
  }
  return JSON.stringify(val);
}

function arrApproxEqual(a, b, eps = 1e-5) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > eps) return false;
  }
  return true;
}

function texInfoSnap(ti) {
  if (!ti) return null;
  return {
    index: ti.index,
    texCoord: ti.texCoord ?? 0,
    scale: ti.scale ?? null,
    strength: ti.strength ?? null,
    extensionsKey: stableJson(ti.extensions || {}),
  };
}

export function snapshotGlbJson(json, totalBytes = 0) {
  const nodes = json.nodes || [];
  const meshes = json.meshes || [];
  const accessors = json.accessors || [];
  const materials = json.materials || [];
  const textures = json.textures || [];
  const images = json.images || [];
  const samplers = json.samplers || [];
  const animations = json.animations || [];
  const skins = json.skins || [];
  const scenes = json.scenes || [];

  let primitiveCount = 0;
  let triangleCount = 0;
  let vertexCount = 0;
  const primSignatures = [];
  const meshTris = [];
  for (const m of meshes) {
    let mTris = 0;
    for (const p of m.primitives || []) {
      primitiveCount++;
      const mode = p.mode ?? 4;
      const posIdx = p.attributes?.POSITION;
      const vCount = posIdx !== undefined ? (accessors[posIdx]?.count ?? 0) : 0;
      vertexCount += vCount;
      const idxCount = p.indices !== undefined ? (accessors[p.indices]?.count ?? 0) : vCount;
      const pTris = mode === 4 ? idxCount / 3 : (mode === 5 || mode === 6 ? Math.max(0, idxCount - 2) : 0);
      mTris += pTris;
      triangleCount += pTris;
      primSignatures.push({
        mode,
        semantics: Object.keys(p.attributes || {}).sort(),
        targetCount: (p.targets || []).length,
        hasIndices: p.indices !== undefined,
        material: p.material ?? null,
        tris: pTris,
        attrTypes: Object.fromEntries(
          Object.entries(p.attributes || {}).sort().map(([k, idx]) => [k, accessors[idx]?.type ?? null])
        ),
      });
    }
    meshTris.push(mTris);
  }

  const matMeta = materials.map((m) => {
    const pbr = m.pbrMetallicRoughness || {};
    return {
      name: m.name ?? null,
      alphaMode: m.alphaMode ?? 'OPAQUE',
      alphaCutoff: m.alphaMode === 'MASK' ? (m.alphaCutoff ?? 0.5) : null,
      doubleSided: Boolean(m.doubleSided),
      baseColorFactor: pbr.baseColorFactor ?? [1, 1, 1, 1],
      metallicFactor: pbr.metallicFactor ?? 1,
      roughnessFactor: pbr.roughnessFactor ?? 1,
      emissiveFactor: m.emissiveFactor ?? [0, 0, 0],
      slots: {
        baseColorTexture: texInfoSnap(pbr.baseColorTexture),
        metallicRoughnessTexture: texInfoSnap(pbr.metallicRoughnessTexture),
        normalTexture: texInfoSnap(m.normalTexture),
        occlusionTexture: texInfoSnap(m.occlusionTexture),
        emissiveTexture: texInfoSnap(m.emissiveTexture),
      },
      extensionsKey: stableJson(m.extensions || {}),
    };
  });

  const dualSourceTextures = textures.filter(
    (t) => t.source !== undefined && t.extensions?.EXT_texture_webp?.source !== undefined
  ).length;

  const mimeCounts = {};
  for (const im of images) {
    const mm = im.mimeType ?? 'unknown';
    mimeCounts[mm] = (mimeCounts[mm] || 0) + 1;
  }

  return {
    totalBytes,
    extensionsUsed: [...(json.extensionsUsed || [])].sort(),
    extensionsRequired: [...(json.extensionsRequired || [])].sort(),
    defaultScene: json.scene ?? 0,
    scenes: scenes.map((s) => ({ name: s.name ?? null, nodes: [...(s.nodes || [])] })),
    nodeCount: nodes.length,
    nodeNames: nodes.map((n) => n.name ?? null),
    nodeTree: nodes.map((n) => ({
      name: n.name ?? null,
      mesh: n.mesh ?? null,
      skin: n.skin ?? null,
      weights: n.weights ? [...n.weights] : null,
      children: n.children ? [...n.children] : [],
      translation: n.translation ? [...n.translation] : null,
      rotation: n.rotation ? [...n.rotation] : null,
      scale: n.scale ? [...n.scale] : null,
      matrix: n.matrix ? [...n.matrix] : null,
    })),
    meshCount: meshes.length,
    meshTris,
    primitiveCount,
    triangleCount,
    vertexCount,
    primSignatures,
    accessorCount: accessors.length,
    accessorMeta: accessors.map((a) => ({
      count: a.count,
      componentType: a.componentType,
      type: a.type,
      normalized: Boolean(a.normalized),
      sparse: Boolean(a.sparse),
    })),
    materialCount: materials.length,
    matMeta,
    textureCount: textures.length,
    dualSourceTextures,
    samplerCount: samplers.length,
    samplers: samplers.map((s) => stableJson(s)),
    imageCount: images.length,
    mimeCounts,
    skinCount: skins.length,
    animationCount: animations.length,
    animMeta: animations.map((a) => ({
      name: a.name ?? null,
      channels: (a.channels || []).map((c) => ({
        targetNode: c.target?.node ?? null,
        targetNodeName: c.target?.node !== undefined ? (nodes[c.target.node]?.name ?? null) : null,
        targetPath: c.target?.path ?? null,
        interpolation: a.samplers?.[c.sampler]?.interpolation ?? 'LINEAR',
      })),
    })),
  };
}

export function diffGlbSnapshots(before, after, opts = {}) {
  const {
    allowQuantize = false,
    allowVertexChange = false,
    allowAddedRequiredExts = [],
    stripSpec = null, // { strippedNodeIndices: Set<number>, expectedRemovedTris: number, survivingMatNames: Set<string> }
    forbidDraco = true,
    requiredPoseNodes = [],
  } = opts;
  const errors = [];

  if (forbidDraco && after.extensionsUsed.includes('KHR_draco_mesh_compression')) {
    errors.push('禁止出现 KHR_draco_mesh_compression');
  }
  const allowedReq = new Set([...before.extensionsRequired, ...allowAddedRequiredExts]);
  for (const ext of after.extensionsRequired) {
    if (!allowedReq.has(ext)) errors.push(`新增未允许的 extensionsRequired: ${ext}`);
  }
  if (after.extensionsUsed.includes('KHR_texture_transform') && !before.extensionsUsed.includes('KHR_texture_transform')) {
    errors.push('禁止静默新增 KHR_texture_transform');
  }
  if (before.defaultScene !== after.defaultScene || stableJson(before.scenes) !== stableJson(after.scenes)) {
    errors.push('scenes 或默认 scene 节点索引变化');
  }
  if (before.skinCount !== after.skinCount) errors.push(`skinCount 变化: ${before.skinCount} -> ${after.skinCount}`);
  if (before.nodeCount !== after.nodeCount) errors.push(`nodeCount 变化: ${before.nodeCount} -> ${after.nodeCount}`);
  if (stableJson(before.nodeNames) !== stableJson(after.nodeNames)) errors.push('nodeNames 顺序或名称变化');

  for (let i = 0; i < Math.min(before.nodeTree.length, after.nodeTree.length); i++) {
    const bn = before.nodeTree[i];
    const an = after.nodeTree[i];
    if (stableJson(bn.children) !== stableJson(an.children)) errors.push(`node[${i}](${bn.name}) children 变化`);
    if (bn.skin !== an.skin || stableJson(bn.weights) !== stableJson(an.weights)) {
      errors.push(`node[${i}](${bn.name}) skin/weights 变化`);
    }
    if (stripSpec) {
      if (stripSpec.strippedNodeIndices.has(i)) {
        if (an.mesh !== null) errors.push(`预期剥离节点[${i}](${bn.name}) 仍绑定 mesh=${an.mesh}`);
      } else if ((bn.mesh === null) !== (an.mesh === null)) {
        errors.push(`非剥离节点[${i}](${bn.name}) mesh 存在性变化: ${bn.mesh} -> ${an.mesh}`);
      }
    } else if (bn.mesh !== an.mesh) {
      errors.push(`node[${i}](${bn.name}) mesh 绑定变化: ${bn.mesh} -> ${an.mesh}`);
    }
    if (!allowQuantize) {
      if (
        !arrApproxEqual(bn.translation, an.translation) ||
        !arrApproxEqual(bn.rotation, an.rotation) ||
        !arrApproxEqual(bn.scale, an.scale) ||
        !arrApproxEqual(bn.matrix, an.matrix)
      ) {
        errors.push(`node[${i}](${bn.name}) TRS/matrix 变化`);
      }
    } else {
      // quantize 只允许 translation/scale 承载反量化偏移，禁止改动 rotation 或拆解 matrix
      if (!arrApproxEqual(bn.rotation, an.rotation)) {
        errors.push(`node[${i}](${bn.name}) quantize 后 rotation 异常变化`);
      }
      if (!arrApproxEqual(bn.matrix, an.matrix)) {
        errors.push(`node[${i}](${bn.name}) quantize 后 matrix 异常变化`);
      }
    }
  }

  if (stripSpec) {
    const actualRemoved = before.triangleCount - after.triangleCount;
    if (Math.abs(actualRemoved - stripSpec.expectedRemovedTris) > 1e-6) {
      errors.push(`剥离三角面不符: 预期 ${stripSpec.expectedRemovedTris}, 实际 ${actualRemoved}`);
    }
  } else {
    if (before.meshCount !== after.meshCount) errors.push(`meshCount 变化: ${before.meshCount} -> ${after.meshCount}`);
    if (before.primitiveCount !== after.primitiveCount) errors.push(`primitiveCount 变化: ${before.primitiveCount} -> ${after.primitiveCount}`);
    if (Math.abs(before.triangleCount - after.triangleCount) > 1e-6) {
      errors.push(`triangleCount 变化: ${before.triangleCount} -> ${after.triangleCount}`);
    }
    if (!allowVertexChange && before.vertexCount !== after.vertexCount) {
      errors.push(`vertexCount 变化: ${before.vertexCount} -> ${after.vertexCount}`);
    }
    if (before.primSignatures.length !== after.primSignatures.length) {
      errors.push('primSignatures 长度变化');
    } else {
      for (let i = 0; i < before.primSignatures.length; i++) {
        const bp = before.primSignatures[i];
        const ap = after.primSignatures[i];
        const idxOk = allowVertexChange ? (!bp.hasIndices || ap.hasIndices) : bp.hasIndices === ap.hasIndices;
        if (
          bp.mode !== ap.mode ||
          bp.targetCount !== ap.targetCount ||
          bp.material !== ap.material ||
          !idxOk ||
          stableJson(bp.semantics) !== stableJson(ap.semantics) ||
          stableJson(bp.attrTypes) !== stableJson(ap.attrTypes)
        ) {
          errors.push(`primitive[${i}] 签名/语义/attrType/材质绑定变化`);
        }
      }
    }
  }

  if (!allowQuantize && !allowVertexChange && !stripSpec) {
    if (before.accessorCount !== after.accessorCount) {
      errors.push(`accessorCount 变化: ${before.accessorCount} -> ${after.accessorCount}`);
    } else if (stableJson(before.accessorMeta) !== stableJson(after.accessorMeta)) {
      errors.push('accessor componentType/type/count/normalized 变化');
    }
  } else if (allowQuantize && !stripSpec) {
    if (before.accessorCount !== after.accessorCount) {
      errors.push(`quantize 后 accessorCount 变化: ${before.accessorCount} -> ${after.accessorCount}`);
    } else {
      for (let i = 0; i < before.accessorMeta.length; i++) {
        const ba = before.accessorMeta[i];
        const aa = after.accessorMeta[i];
        if (!Number.isInteger(aa.count) || aa.count < 0 || ba.count !== aa.count || ba.type !== aa.type || ba.sparse !== aa.sparse) {
          errors.push(`quantize 后 accessor[${i}] count/type/sparse 异常`);
        }
      }
    }
  }

  // 材质/贴图/采样器校验（stripSpec 仅释放孤立 mesh/accessor，不删材质，因此同样做 1:1 校验）
  if (before.materialCount !== after.materialCount) errors.push(`materialCount 变化: ${before.materialCount} -> ${after.materialCount}`);
  if (before.textureCount !== after.textureCount) errors.push(`textureCount 变化: ${before.textureCount} -> ${after.textureCount}`);
  if (before.imageCount !== after.imageCount) errors.push(`imageCount 变化: ${before.imageCount} -> ${after.imageCount}`);
  if (before.samplerCount !== after.samplerCount || stableJson(before.samplers) !== stableJson(after.samplers)) {
    errors.push('samplers 数量或参数变化');
  }
  for (let i = 0; i < Math.min(before.matMeta.length, after.matMeta.length); i++) {
    if (stableJson(before.matMeta[i]) !== stableJson(after.matMeta[i])) {
      errors.push(`material[${i}](${before.matMeta[i].name}) 参数/槽位/texCoord/alphaMode/extensions 变化`);
    }
  }
  if (stripSpec?.survivingMatNames) {
    const afterNames = new Set(after.matMeta.map((m) => m.name).filter(Boolean));
    for (const nm of stripSpec.survivingMatNames) {
      if (!afterNames.has(nm)) errors.push(`存活材质丢失: ${nm}`);
    }
  }

  if (before.animationCount !== after.animationCount || stableJson(before.animMeta) !== stableJson(after.animMeta)) {
    errors.push('animation channels/targets/interpolation 变化');
  }
  if (requiredPoseNodes.length > 0) {
    const afterSet = new Set(after.nodeNames.filter(Boolean));
    const missing = requiredPoseNodes.filter((n) => !afterSet.has(n));
    if (missing.length > 0) errors.push(`pose 节点缺失 (${missing.length}): ${missing.slice(0, 10).join(', ')}`);
  }
  return errors;
}

function nodeLocalMatrix(n) {
  if (Array.isArray(n.matrix) && n.matrix.length === 16) return n.matrix.slice();
  const [tx, ty, tz] = n.translation || [0, 0, 0];
  const [x, y, z, w] = n.rotation || [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale || [1, 1, 1];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

function matricesApproxEqual(a, b, eps = 1e-4) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const scale = Math.max(1, Math.abs(a[i]), Math.abs(b[i]));
    if (Math.abs(a[i] - b[i]) > eps * scale) return false;
  }
  return true;
}

function normalizeSampler(s) {
  if (!s) return null;
  return {
    ...s,
    wrapS: s.wrapS ?? 10497,
    wrapT: s.wrapT ?? 10497,
  };
}

function resolveSlotTexture(json, ti) {
  if (!ti || ti.index === undefined) return null;
  const tex = (json.textures || [])[ti.index];
  if (!tex) return { missing: true, index: ti.index };
  const src = tex.extensions?.EXT_texture_webp?.source ?? tex.source;
  const im = (json.images || [])[src] || {};
  const sampler = tex.sampler !== undefined ? normalizeSampler((json.samplers || [])[tex.sampler]) : null;
  return {
    image: im.name || `imageIndex:${src}`,
    sampler: sampler ? stableJson(sampler) : null,
    texCoord: ti.texCoord ?? 0,
    scale: ti.scale ?? null,
    strength: ti.strength ?? null,
    extensionsKey: stableJson(ti.extensions || {}),
  };
}

function materialSemantic(json, m) {
  const pbr = m.pbrMetallicRoughness || {};
  return {
    name: m.name ?? null,
    alphaMode: m.alphaMode ?? 'OPAQUE',
    alphaCutoff: m.alphaMode === 'MASK' ? (m.alphaCutoff ?? 0.5) : null,
    doubleSided: Boolean(m.doubleSided),
    baseColorFactor: pbr.baseColorFactor ?? [1, 1, 1, 1],
    metallicFactor: pbr.metallicFactor ?? 1,
    roughnessFactor: pbr.roughnessFactor ?? 1,
    emissiveFactor: m.emissiveFactor ?? [0, 0, 0],
    slots: {
      baseColorTexture: resolveSlotTexture(json, pbr.baseColorTexture),
      metallicRoughnessTexture: resolveSlotTexture(json, pbr.metallicRoughnessTexture),
      normalTexture: resolveSlotTexture(json, m.normalTexture),
      occlusionTexture: resolveSlotTexture(json, m.occlusionTexture),
      emissiveTexture: resolveSlotTexture(json, m.emissiveTexture),
    },
    extensionsKey: stableJson(m.extensions || {}),
  };
}

function accessorProfile(json, idx) {
  if (idx === undefined || idx === null) return null;
  const a = (json.accessors || [])[idx];
  if (!a) return { missing: true, index: idx };
  return {
    componentType: a.componentType,
    type: a.type,
    count: a.count,
    normalized: Boolean(a.normalized),
    sparse: Boolean(a.sparse),
  };
}

/**
 * 语义级 GLB 对比：glTF-Transform 在 read/write 时会重排 accessor / texture 索引、
 * 把缺省 sampler 参数显式写出、清理近零 TRS，这些都属于无语义变化的规范化。
 * 本函数按节点树、图元属性配置、材质槽位解析后的图像身份与 sampler、动画等做语义比较，
 * 只对真正的结构/外观变化报错。用于贴图-only 批处理（Batch C/D）的放行门禁。
 */
export function diffGlbSemanticJson(beforeJson, afterJson, opts = {}) {
  const { allowAddedRequiredExts = [], forbidDraco = true } = opts;
  const errors = [];

  const before = beforeJson && typeof beforeJson === 'object' ? beforeJson : {};
  const after = afterJson && typeof afterJson === 'object' ? afterJson : {};
  const beforeUsed = [...(before.extensionsUsed || [])].sort();
  const afterUsed = [...(after.extensionsUsed || [])].sort();
  const beforeReq = [...(before.extensionsRequired || [])].sort();
  const afterReq = [...(after.extensionsRequired || [])].sort();
  if (forbidDraco && afterUsed.includes('KHR_draco_mesh_compression')) {
    errors.push('禁止出现 KHR_draco_mesh_compression');
  }
  if (afterUsed.includes('KHR_texture_transform') && !beforeUsed.includes('KHR_texture_transform')) {
    errors.push('禁止静默新增 KHR_texture_transform');
  }
  const allowedReq = new Set([...beforeReq, ...allowAddedRequiredExts]);
  for (const ext of afterReq) {
    if (!allowedReq.has(ext)) errors.push(`新增未允许的 extensionsRequired: ${ext}`);
  }

  const bNodes = before.nodes || [];
  const aNodes = after.nodes || [];
  const bMeshes = before.meshes || [];
  const aMeshes = after.meshes || [];
  const bMats = before.materials || [];
  const aMats = after.materials || [];
  const bImages = before.images || [];
  const aImages = after.images || [];

  if ((before.scene ?? 0) !== (after.scene ?? 0)) errors.push('默认 scene 变化');
  if (stableJson(before.scenes || []) !== stableJson(after.scenes || [])) errors.push('scenes 变化');
  if (bNodes.length !== aNodes.length) errors.push(`nodeCount 变化: ${bNodes.length} -> ${aNodes.length}`);
  else {
    const bNames = bNodes.map((n) => n.name ?? null);
    const aNames = aNodes.map((n) => n.name ?? null);
    if (stableJson(bNames) !== stableJson(aNames)) errors.push('nodeNames 顺序或名称变化');
    for (let i = 0; i < bNodes.length; i++) {
      const bn = bNodes[i];
      const an = aNodes[i];
      if (stableJson(bn.children || []) !== stableJson(an.children || [])) {
        errors.push(`node[${i}](${bn.name || ''}) children 变化`);
      }
      if ((bn.mesh ?? null) !== (an.mesh ?? null)) {
        errors.push(`node[${i}](${bn.name || ''}) mesh 绑定变化: ${bn.mesh ?? null} -> ${an.mesh ?? null}`);
      }
      if ((bn.skin ?? null) !== (an.skin ?? null)) {
        errors.push(`node[${i}](${bn.name || ''}) skin 变化`);
      }
      if (stableJson(bn.weights ?? null) !== stableJson(an.weights ?? null)) {
        errors.push(`node[${i}](${bn.name || ''}) weights 变化`);
      }
      if (!matricesApproxEqual(nodeLocalMatrix(bn), nodeLocalMatrix(an))) {
        errors.push(`node[${i}](${bn.name || ''}) 变换矩阵变化`);
      }
    }
  }

  if (bMeshes.length !== aMeshes.length) errors.push(`meshCount 变化: ${bMeshes.length} -> ${aMeshes.length}`);
  else {
    let bTris = 0;
    let aTris = 0;
    let bVerts = 0;
    let aVerts = 0;
    let bPrims = 0;
    let aPrims = 0;
    for (let mi = 0; mi < bMeshes.length; mi++) {
      const bPrimsArr = bMeshes[mi].primitives || [];
      const aPrimsArr = aMeshes[mi].primitives || [];
      if (bPrimsArr.length !== aPrimsArr.length) {
        errors.push(`mesh[${mi}] primitiveCount 变化`);
        continue;
      }
      for (let pi = 0; pi < bPrimsArr.length; pi++) {
        const bp = bPrimsArr[pi];
        const ap = aPrimsArr[pi];
        bPrims++;
        aPrims++;
        const bMode = bp.mode ?? 4;
        const aMode = ap.mode ?? 4;
        const bPos = accessorProfile(before, bp.attributes?.POSITION);
        const aPos = accessorProfile(after, ap.attributes?.POSITION);
        const bIdx = accessorProfile(before, bp.indices);
        const aIdx = accessorProfile(after, ap.indices);
        const bV = bPos?.count ?? 0;
        const aV = aPos?.count ?? 0;
        const bI = bIdx ? bIdx.count : bV;
        const aI = aIdx ? aIdx.count : aV;
        const bT = bMode === 4 ? bI / 3 : (bMode === 5 || bMode === 6 ? Math.max(0, bI - 2) : 0);
        const aT = aMode === 4 ? aI / 3 : (aMode === 5 || aMode === 6 ? Math.max(0, aI - 2) : 0);
        bTris += bT;
        aTris += aT;
        bVerts += bV;
        aVerts += aV;
        const bKeys = Object.keys(bp.attributes || {}).sort();
        const aKeys = Object.keys(ap.attributes || {}).sort();
        const metaOk =
          bMode === aMode &&
          (bp.material ?? null) === (ap.material ?? null) &&
          (bp.indices !== undefined) === (ap.indices !== undefined) &&
          (bp.targets || []).length === (ap.targets || []).length &&
          stableJson(bKeys) === stableJson(aKeys) &&
          stableJson(bIdx) === stableJson(aIdx) &&
          bKeys.every((k) => stableJson(accessorProfile(before, bp.attributes?.[k])) === stableJson(accessorProfile(after, ap.attributes?.[k])));
        if (!metaOk) errors.push(`mesh[${mi}].primitive[${pi}] 属性/索引/材质配置变化`);
        if (Math.abs(bT - aT) > 1e-6) errors.push(`mesh[${mi}].primitive[${pi}] 三角面数变化`);
      }
    }
    if (bVerts !== aVerts) errors.push(`vertexCount 变化: ${bVerts} -> ${aVerts}`);
    if (Math.abs(bTris - aTris) > 1e-6) errors.push(`triangleCount 变化: ${bTris} -> ${aTris}`);
    if (bPrims !== aPrims) errors.push(`primitiveCount 变化: ${bPrims} -> ${aPrims}`);
  }

  if (bMats.length !== aMats.length) errors.push(`materialCount 变化: ${bMats.length} -> ${aMats.length}`);
  else {
    for (let i = 0; i < bMats.length; i++) {
      const bm = materialSemantic(before, bMats[i]);
      const am = materialSemantic(after, aMats[i]);
      if (bm.name !== am.name) errors.push(`material[${i}] 名称变化: ${bm.name} -> ${am.name}`);
      const { name: _bn, ...bRest } = bm;
      const { name: _an, ...aRest } = am;
      if (stableJson(bRest) !== stableJson(aRest)) errors.push(`material[${i}](${bm.name || ''}) 语义/槽位变化`);
    }
  }

  if (bImages.length !== aImages.length) errors.push(`imageCount 变化: ${bImages.length} -> ${aImages.length}`);
  else {
    for (let i = 0; i < bImages.length; i++) {
      const bn = bImages[i].name ?? null;
      const an = aImages[i].name ?? null;
      if (bn !== an) errors.push(`image[${i}] 名称/顺序变化: ${bn} -> ${an}`);
      const bmime = bImages[i].mimeType ?? null;
      const amime = aImages[i].mimeType ?? null;
      const okMime = bmime === amime || (bmime === 'image/png' && amime === 'image/webp');
      if (!okMime) errors.push(`image[${i}] mime 变化: ${bmime} -> ${amime}`);
    }
  }
  const afterTextures = after.textures || [];
  const dualAfter = afterTextures.filter(
    (t) => t.source !== undefined && t.extensions?.EXT_texture_webp?.source !== undefined
  ).length;
  if (dualAfter > 0) errors.push(`出现 dual-source 纹理: ${dualAfter}`);

  if (stableJson(before.skins || []) !== stableJson(after.skins || [])) errors.push('skins 变化');
  const bAnim = (before.animations || []).map((a) => ({
    name: a.name ?? null,
    channels: (a.channels || []).map((c) => ({
      targetNode: c.target?.node ?? null,
      targetNodeName: c.target?.node !== undefined ? ((bNodes[c.target.node] || {}).name ?? null) : null,
      targetPath: c.target?.path ?? null,
      interpolation: a.samplers?.[c.sampler]?.interpolation ?? 'LINEAR',
    })),
  }));
  const aAnim = (after.animations || []).map((a) => ({
    name: a.name ?? null,
    channels: (a.channels || []).map((c) => ({
      targetNode: c.target?.node ?? null,
      targetNodeName: c.target?.node !== undefined ? ((aNodes[c.target.node] || {}).name ?? null) : null,
      targetPath: c.target?.path ?? null,
      interpolation: a.samplers?.[c.sampler]?.interpolation ?? 'LINEAR',
    })),
  }));
  if (stableJson(bAnim) !== stableJson(aAnim)) errors.push('animations 变化');

  return errors;
}

import { Cartesian3, Matrix3, Matrix4, Quaternion } from 'cesium';

export async function loadFlapHinges(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`flap hinges 加载失败 ${res.status}: ${url}`);
  return res.json();
}

/**
 * 铰链表安全门禁。
 *
 * flap-hinges.json 由离线 Blender 管线生成，部分族的 maxDeg 明显不是襟翼
 * 行程（A332 实测 158–163°、A333 77–81°），直接驱动会让整块翼面翻转、
 * 后缘出现锯齿和镂空。运行时无法凭元数据判断真正铰链轴是否可信，因此：
 *   - 任何面板超出 60° / 0.8 m 平移 → 整族冻结在 rest（宁可不摆，不留破面）；
 *   - 单面板轻微越界 → 夹到 45° / 0.65 m；
 *   - 无效 node/角度 → 丢弃。
 * `frozen` 会暴露给验收诊断，后续重烘铰链表后再解除。
 */
export const HINGE_MAX_SAFE_DEG = 60;
export const HINGE_MAX_SAFE_TRANSLATE_M = 0.8;
export const HINGE_CLAMP_DEG = 45;
export const HINGE_CLAMP_TRANSLATE_M = 0.65;

export function sanitizeHingeMeta(meta) {
  const panels = Array.isArray(meta?.panels) ? meta.panels : [];
  const diagnostics = [];
  let suspicious = false;
  const safePanels = [];
  for (const p of panels) {
    const deg = Number(p.maxDeg);
    const translate = Number(p.maxTranslate);
    if (!p.node) {
      diagnostics.push({ node: p.node ?? null, reason: 'missing-node' });
      continue;
    }
    if (!Number.isFinite(deg) || deg <= 0 || !Number.isFinite(translate)) {
      diagnostics.push({ node: p.node, reason: 'invalid-range' });
      continue;
    }
    if (deg > HINGE_MAX_SAFE_DEG || translate > HINGE_MAX_SAFE_TRANSLATE_M) {
      suspicious = true;
      diagnostics.push({
        node: p.node,
        reason: 'unsafe-range',
        maxDeg: deg,
        maxTranslate: translate,
      });
    }
    safePanels.push({
      ...p,
      maxDeg: Math.min(deg, HINGE_CLAMP_DEG),
      maxTranslate: Math.min(Math.max(translate, 0), HINGE_CLAMP_TRANSLATE_M),
    });
  }
  if (suspicious) {
    return {
      ...meta,
      panels: [],
      frozen: true,
      diagnostics,
      originalPanelCount: panels.length,
    };
  }
  return {
    ...meta,
    panels: safePanels,
    frozen: false,
    diagnostics,
    originalPanelCount: panels.length,
  };
}

/**
 * 襟翼铰链驱动（只用 Cesium 公开 API）。
 *
 * GLB 中每块襟翼前有一个 FLAP_PIVOT_* 节点：
 *   - 节点原点在真实铰链线上（Blender 中由襟翼前缘拟合）
 *   - 节点本地 X 轴 = 真实铰链轴，本地 Z 轴 = 弦向（+Z 朝机头）
 *   - 襟翼网格是 pivot 的子节点，pivot 的 rest 矩阵保存在 originalMatrix
 *
 * 每帧只需在 pivot 本地空间做：
 *   local = T(0, 0, -translate) * Rx(sign * angle)
 *   node.matrix = originalMatrix * local
 *
 * ModelNode.matrix 是相对父节点的局部矩阵，originalMatrix 是公开属性；
 * 不再读取 _computedTransform，也不需要在模型空间反解父矩阵。
 */
export function createFlapDriver(model, meta) {
  const safeMeta = sanitizeHingeMeta(meta);
  const panels = [];
  for (const p of safeMeta.panels || []) {
    const node = model.getNode(p.node);
    if (!node) {
      console.warn('[flaps] missing node', p.node);
      continue;
    }
    const rest = node.originalMatrix
      ? Matrix4.clone(node.originalMatrix)
      : Matrix4.clone(node.matrix);
    panels.push({
      node,
      rest,
      sign: p.sign ?? 1,
      maxRad: ((p.maxDeg ?? 25) * Math.PI) / 180,
      maxTranslate: p.maxTranslate ?? 0,
      group: p.group,
      side: p.side,
      name: p.node,
    });
  }

  const q = new Quaternion();
  const m3 = new Matrix3();
  const r = new Matrix4();
  const t = new Matrix4();
  const local = new Matrix4();
  const out = new Matrix4();
  const transVec = new Cartesian3();
  const zero = Cartesian3.ZERO;

  function apply(panel, percent) {
    // 平滑起止，避免 0/1 附近速度突变；每块面板仍使用自己的最大角
    const e = percent * percent * (3 - 2 * percent);
    const angle = panel.sign * panel.maxRad * e;
    Quaternion.fromAxisAngle(Cartesian3.UNIT_X, angle, q);
    Matrix3.fromQuaternion(q, m3);
    Matrix4.fromRotationTranslation(m3, zero, r);
    // glTF 的 pivot local +Z 指向机头，沿 -Z 后退
    transVec.x = 0;
    transVec.y = 0;
    transVec.z = -panel.maxTranslate * e;
    Matrix4.fromTranslation(transVec, t);
    Matrix4.multiply(t, r, local);
    Matrix4.multiply(panel.rest, local, out);
    panel.node.matrix = Matrix4.clone(out, panel.node.matrix);
  }

  function setPercent(percent) {
    const p = Math.min(1, Math.max(0, percent));
    for (const panel of panels) apply(panel, p);
  }

  return {
    setPercent,
    /** 验收用：当前各铰链面板的局部矩阵（Cesium Matrix4 列主序）。 */
    snapshot() {
      return panels.map((p) => ({
        node: p.name,
        matrix: Array.from(p.node.matrix || []),
      }));
    },
    get panelCount() {
      return panels.length;
    },
    get groups() {
      return [...new Set(panels.map((p) => p.group))];
    },
    get restMatrices() {
      return panels.map((p) => ({
        node: p.name,
        t: Matrix4.getTranslation(p.rest, new Cartesian3()),
      }));
    },
    get diagnostics() {
      return {
        frozen: safeMeta.frozen === true,
        originalPanelCount: safeMeta.originalPanelCount ?? 0,
        dropped: safeMeta.diagnostics || [],
      };
    },
  };
}

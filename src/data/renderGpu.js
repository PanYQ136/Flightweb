/**
 * R11：主渲染 context 的 GPU 型号（诚实性核心）。
 * 只从 Cesium 主 canvas 的既有 WebGL context 读取（同一 canvas 重复 getContext
 * 返回既有 context，不会新建、不会换 GPU）；临时探测值 __GEV_GPU_NAME 禁用于显示。
 * 清洗 (0x…) 与 ANGLE (…) 外壳，只留型号；失败回退 RENDERER，再失败 null。
 */
export function cleanGpuRenderer(raw) {
  let s = String(raw || '')
    .replace(/\s*\(0x[0-9a-f]+\)/gi, '')
    .trim();
  if (!s) return null;
  // 仅当确为 ANGLE(…) 外壳时才剥尾部右括号，避免误删型号自带的「)」。
  const hadAngle = /^ANGLE\s*\(/i.test(s);
  s = s.replace(/^ANGLE\s*\(/i, '');
  if (hadAngle) s = s.replace(/\)\s*$/, '');
  const parts = s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  let model = parts.length > 1 ? parts[1] : parts[0] || '';
  // ANGLE Vulkan 后端：型号字段形如 "Vulkan 1.3.0 (真实型号)"。
  // Vulkan 是图形 API 名而非驱动后缀，旧逻辑把它整段剥离会把
  // NVIDIA / AMD / Intel 的真显卡误判成"不可读"。先从括号内取真型号。
  const vkMatch = /^Vulkan\s+v?[\d.]+\s*\((.+)\)$/i.exec(model);
  if (vkMatch) {
    model = vkMatch[1].trim();
  } else {
    model = model
      .replace(/\s*(Direct3D|D3D|OpenGL|Open GL|Metal).*$/i, '')
      .replace(/\s+vs_\d+.*$/i, '')
      .replace(/\s+ps_\d+.*$/i, '')
      .trim();
  }
  if (!model) return null;
  // ANGLE Vulkan 的真实驱动串会把 vendor 重复一次
  // （NVIDIA NVIDIA GeForce RTX 3060 Laptop GPU）；只去重紧邻的重复前缀，
  // 不改判据（非空即真 GPU），也不碰型号里 legitimate 的重复词。
  model = model.replace(/^(NVIDIA|AMD|Intel)\s+\1(?=\s|$)/i, '$1').trim();
  // 通用/软件光栅字符串不是 GPU 型号：视为不可读（UI 走降级文案）。
  // Vulkan 兜底：异常格式下仍以 Vulkan 开头时不把 API 名当型号展示。
  if (
    /^(WebKit WebGL|WebGL|SwiftShader|Software|Microsoft Basic Render|Vulkan)/i.test(
      model,
    )
  )
    return null;
  return model;
}

export function getRenderGpuLabel(viewer) {
  try {
    const canvas = viewer?.scene?.canvas;
    if (!canvas?.getContext) return null;
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return null;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const raw = ext
      ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    return cleanGpuRenderer(raw);
  } catch {
    return null;
  }
}

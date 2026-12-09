/**
 * R11 单测：型号清洗 + powerPreference 原样保留（源码断言）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleanGpuRenderer, getRenderGpuLabel } from '../src/data/renderGpu.js';

test('R11 清洗 ANGLE/0x/驱动后缀只留型号', () => {
  assert.equal(
    cleanGpuRenderer(
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    ),
    'NVIDIA GeForce RTX 3060',
  );
  assert.equal(
    cleanGpuRenderer(
      'ANGLE (Intel, Intel(R) UHD Graphics (0x00009BC4) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    ),
    'Intel(R) UHD Graphics',
  );
  assert.equal(cleanGpuRenderer(''), null);
  assert.equal(cleanGpuRenderer(null), null);
});

test('R11 Vulkan 后端：真显卡从括号内取型号，软件光栅仍不可读', () => {
  // 回归：Vulkan 是 API 名不是驱动后缀，旧实现整段剥离会把真卡误报不可读。
  assert.equal(
    cleanGpuRenderer(
      'ANGLE (NVIDIA, Vulkan 1.3.0 (NVIDIA GeForce RTX 3060 Laptop GPU), NVIDIA driver)',
    ),
    'NVIDIA GeForce RTX 3060 Laptop GPU',
  );
  assert.equal(
    cleanGpuRenderer(
      'ANGLE (AMD, Vulkan 1.3.0 (AMD Radeon RX 6800), AMD driver)',
    ),
    'AMD Radeon RX 6800',
  );
  // 软件光栅即便走 Vulkan，也不得被当成真 GPU 型号。
  assert.equal(
    cleanGpuRenderer(
      'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
    ),
    null,
  );
  // 本机 RTX 3060 真实驱动串：vendor 重复 + 十六进制后缀，只留干净型号。
  assert.equal(
    cleanGpuRenderer(
      'ANGLE (NVIDIA, Vulkan 1.4.357 (NVIDIA NVIDIA GeForce RTX 3060 Laptop GPU (0x00002520)), NVIDIA)',
    ),
    'NVIDIA GeForce RTX 3060 Laptop GPU',
  );
});

test('R11 无 viewer/context 安全返回 null', () => {
  assert.equal(getRenderGpuLabel(null), null);
  assert.equal(getRenderGpuLabel({}), null);
});

test('R11 主 canvas mock：取既有 context 的 UNMASKED 值', () => {
  const gl = {
    getExtension: (n) =>
      n === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 1 } : null,
    getParameter: (p) =>
      p === 1
        ? 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060, D3D11)'
        : 'WebKit WebGL',
    RENDERER: 2,
  };
  const viewer = { scene: { canvas: { getContext: () => gl } } };
  assert.equal(getRenderGpuLabel(viewer), 'NVIDIA GeForce RTX 3060');
});

test('R11 扩展不可用回退 RENDERER；通用/软件字符串视为不可读', () => {
  const gl = {
    getExtension: () => null,
    getParameter: () => 'WebKit WebGL',
    RENDERER: 2,
  };
  const viewer = { scene: { canvas: { getContext: () => gl } } };
  assert.equal(getRenderGpuLabel(viewer), null);
  const gl2 = {
    getExtension: () => null,
    getParameter: () => 'Mesa Intel(R) UHD Graphics (CML GT2)',
    RENDERER: 2,
  };
  assert.equal(
    getRenderGpuLabel({ scene: { canvas: { getContext: () => gl2 } } }),
    'Mesa Intel(R) UHD Graphics (CML GT2)',
  );
  const bad = {
    scene: {
      canvas: {
        getContext: () => {
          throw new Error('no ctx');
        },
      },
    },
  };
  assert.equal(getRenderGpuLabel(bad), null);
});

test('R11 powerPreference high-performance 原样保留', () => {
  const src = readFileSync(
    new URL('../src/adapter/cesium/viewer.js', import.meta.url),
    'utf8',
  );
  assert.match(src, /powerPreference:\s*'high-performance'/);
});

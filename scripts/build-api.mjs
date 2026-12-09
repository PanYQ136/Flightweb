/**
 * Vite JS API 构建入口（清单 §4"构建脚本固化"，2026-11-20）。
 *
 * 为什么存在：CLI `vite build` 在 safe-delete shim 环境下清理 dist 时
 * spawnSync genie-trash ETIMEDOUT 卡死（_logs/handoff-build6.log）。
 * JS API + emptyOutDir:false + copyPublicDir:false 不触发 rmSync 清理路径：
 *   - public 不拷贝：3375 套 GLB（1.2GB）由 server.mjs /models/** 回退提供。
 * 判据/断言与本脚本无关，不影响任何门禁口径。
 *
 * F-4：emptyOutDir:false 会让带 hash 的旧 assets chunk 无限累积。构建前只清
 * 本脚本自己的输出目录 dist/assets（vite 的 hash 产物 + 随后重拷的 logos）。
 * 不动 dist/terrain（本地地形静态数据，server.mjs 无 public 回退）、
 * dist/cesium（vite-plugin-cesium 每次构建重拷）与 dist/index.html（覆盖写）；
 * /models/** 本就不进 dist（public 回退）。清理失败仅告警，不阻塞构建。
 *
 * 用法：npm run build:api
 */
import { build } from 'vite';
import { cp, rm } from 'node:fs/promises';

const t0 = Date.now();
try {
  try {
    await rm('dist/assets', { recursive: true, force: true });
  } catch (e) {
    console.warn('CLEAN_SKIP dist/assets:', e?.message || e);
  }
  await build({
    configFile: './vite.config.js',
    build: { copyPublicDir: false, emptyOutDir: false },
  });
  // copyPublicDir:false keeps the 1.2 GB model tree out of dist, but the
  // detail card's 125 airline logos are small and need to exist in dist for
  // `vite preview` (server.mjs already falls back to the root assets copy).
  await cp('public/assets/logos', 'dist/assets/logos', { recursive: true });
  console.log(`BUILD_OK in ${((Date.now() - t0) / 1000).toFixed(2)}s`);
} catch (e) {
  console.error('BUILD_FAIL', e?.stack || e);
  process.exitCode = 1;
}

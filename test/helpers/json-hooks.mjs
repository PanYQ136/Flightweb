/**
 * Node 侧 JSON 模块钩子（由 register-json-hooks.mjs 注册，供 `npm run test:unit`）。
 *
 * 应用按 Vite 官方做法直接 `import('./locales/zh-CN.json')`，不带导入属性：
 * 浏览器与 Vite dev 下带 `with { type: 'json' }` 反而加载失败（Vite 把
 * `.json?import` 以 text/javascript 返回，浏览器按 JSON 模块校验即失败并回退英文）。
 * 但 Node 的 ESM 规定 JSON 模块必须带该属性，否则
 * `ERR_IMPORT_ATTRIBUTE_MISSING` —— 单测直接跑 `src/i18n/catalogs.js` 时词表
 * 永远加载不出来。此钩子把 `.json` 按 Vite 同样的方式包成 ES 模块
 * （`export default …`），只影响测试进程，不改应用代码。
 * @type {import('node:module').LoadFn}
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function load(url, context, nextLoad) {
  if (url.split('?')[0].endsWith('.json')) {
    const text = await readFile(fileURLToPath(url), 'utf8');
    return {
      format: 'module',
      source: `export default ${text};`,
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}

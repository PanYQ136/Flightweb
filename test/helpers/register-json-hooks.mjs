/**
 * `node --import test/helpers/register-json-hooks.mjs --test …` 的入口：
 * 在任何测试文件被求值之前注册 JSON 模块钩子（见 json-hooks.mjs）。
 * package.json 的 `test:unit` 脚本带上这个 --import。
 */
import { register } from 'node:module';

await register('./json-hooks.mjs', import.meta.url);

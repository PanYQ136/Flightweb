/**
 * Provider 注册表挂载守卫：Variflight 插件必须进入共享注册表，且 dev/preview
 * 与生产 server.mjs 走同一套路由顺序。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiProxyPlugins } from '../server/providers/index.js';

test('variflight 插件已注册并提供 dev/preview 挂载钩子', () => {
  const plugins = createApiProxyPlugins({});
  const variflight = plugins.find((p) => p.name === 'variflight-proxy');
  assert.ok(variflight, 'variflight-proxy 必须出现在插件注册表中');
  assert.equal(typeof variflight.configureServer, 'function');
  assert.equal(typeof variflight.configurePreviewServer, 'function');
});

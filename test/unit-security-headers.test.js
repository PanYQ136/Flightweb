import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SECURITY_HEADERS,
  applySecurityHeaders,
} from '../server/security-headers.mjs';

test('基础安全响应头齐全且取值合理', () => {
  assert.equal(SECURITY_HEADERS['x-content-type-options'], 'nosniff');
  assert.equal(SECURITY_HEADERS['x-frame-options'], 'DENY');
  assert.equal(
    SECURITY_HEADERS['referrer-policy'],
    'strict-origin-when-cross-origin',
  );
  const permissions = SECURITY_HEADERS['permissions-policy'];
  for (const feature of [
    'camera=()',
    'microphone=()',
    'payment=()',
    'usb=()',
  ]) {
    assert.match(permissions, new RegExp(feature.replace(/[()]/g, '\\$&')));
  }
  // 应用保留了“定位到我”，权限策略不得把 geolocation 一并禁用。
  assert.doesNotMatch(permissions, /geolocation/);
});

test('CSP 以 Report-Only 下发并覆盖瓦片/地形/Worker 来源', () => {
  const csp = SECURITY_HEADERS['content-security-policy-report-only'];
  assert.ok(csp, '缺少 CSP Report-Only');
  assert.doesNotMatch(csp, /report-uri|report-to/, '未配置上报端点时无需声明');
  for (const directive of [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ]) {
    assert.ok(csp.includes(directive), `CSP 缺少指令：${directive}`);
  }
  for (const origin of [
    'https://server.arcgisonline.com',
    'https://*.is.autonavi.com',
    'https://*.tianditu.gov.cn',
    'https://terrain.reearth.land',
    'https://buildings.reearth.land',
  ]) {
    assert.ok(csp.includes(origin), `CSP 缺少来源：${origin}`);
  }
  // 真正生效的安全头里不应出现强制版 CSP（先 Report-Only 观察）。
  assert.equal(SECURITY_HEADERS['content-security-policy'], undefined);
});

test('applySecurityHeaders 在写出响应前把全部头挂到 res', () => {
  const headers = new Map();
  const res = {
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), String(value));
    },
  };
  applySecurityHeaders(res);
  assert.equal(headers.size, Object.keys(SECURITY_HEADERS).length);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(headers.get(name), value);
  }
});

test('server.mjs 在 handleRequest 最早时机调用 applySecurityHeaders', () => {
  const source = readFileSync(
    new URL('../server.mjs', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /import \{ applySecurityHeaders \} from '\.\/server\/security-headers\.mjs'/,
  );
  assert.match(
    source,
    /function handleRequest\(req, res, url\) \{\n[\s\S]{0,200}?applySecurityHeaders\(res\);\n\s*if \(applyCors\(req, res\)\) return;/,
  );
});

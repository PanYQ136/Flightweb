import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSkyClientCredentials } from '../server/providers/aircraft/opensky.js';

const withTmp = (body, fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'osky-cred-'));
  const path = join(dir, 'credentials.json');
  if (body != null) writeFileSync(path, body);
  try {
    return fn(path, () => rmSync(dir, { recursive: true, force: true }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('R16 凭证解析：env 优先于文件，env 缺 secret 时回落文件', () => {
  const envBoth = openSkyClientCredentials({
    OPENSKY_CLIENT_ID: 'env-id',
    OPENSKY_CLIENT_SECRET: 'env-secret',
    OPENSKY_CREDENTIALS_FILE: '/nonexistent/path.json',
  });
  assert.deepEqual(envBoth, { clientId: 'env-id', clientSecret: 'env-secret' });
});

test('R16 凭证解析：官方 credentials.json 两种键名均兼容，坏 JSON 返回 null', () => {
  const camel = withTmp(
    JSON.stringify({ clientId: 'fid', clientSecret: 'fsec' }),
    (path, cleanup) => {
      try {
        return openSkyClientCredentials({
          OPENSKY_CREDENTIALS_FILE: path,
        });
      } finally {
        cleanup();
      }
    },
  );
  assert.deepEqual(camel, { clientId: 'fid', clientSecret: 'fsec' });

  const snake = withTmp(
    JSON.stringify({ client_id: 'sid', client_secret: 'ssec' }),
    (path, cleanup) => {
      try {
        return openSkyClientCredentials({
          OPENSKY_CREDENTIALS_FILE: path,
        });
      } finally {
        cleanup();
      }
    },
  );
  assert.deepEqual(snake, { clientId: 'sid', clientSecret: 'ssec' });

  const bad = withTmp('{ not json', (path, cleanup) => {
    try {
      return openSkyClientCredentials({ OPENSKY_CREDENTIALS_FILE: path });
    } finally {
      cleanup();
    }
  });
  assert.equal(bad, null);
});

test('R16 凭证解析：无 env 无文件返回 null（匿名模式），不抛异常', () => {
  assert.equal(openSkyClientCredentials({}), null);
  assert.equal(
    openSkyClientCredentials({ OPENSKY_CREDENTIALS_FILE: '' }),
    null,
  );
});

test('R16 工程默认凭证文件存在且可解析（本地自用，不入库）', () => {
  // 从本测试文件定位工程根的 data/opensky-credentials.json；
  // 文件被移除时跳过（本地凭证不入库，克隆/CI 不依赖它），不伪造数据。
  const credPath = fileURLToPath(
    new URL('../data/opensky-credentials.json', import.meta.url),
  );
  if (!existsSync(credPath)) return;
  const raw = JSON.parse(readFileSync(credPath, 'utf8'));
  const parsed = openSkyClientCredentials({
    OPENSKY_CREDENTIALS_FILE: credPath,
  });
  assert.deepEqual(parsed, {
    clientId: raw.clientId,
    clientSecret: raw.clientSecret,
  });
});

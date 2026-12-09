/**
 * 地形地址解析单测：默认值、关闭开关、本地切片开关、env 覆盖与空白处理。
 * 只测纯函数，不加载 Cesium，也不创建 Viewer。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOCAL_TERRAIN_URL,
  REEARTH_TERRAIN_URL,
  TERRAIN_MODE_STORAGE_KEY,
  readStoredTerrainMode,
  resolveTerrainSelection,
  resolveTerrainUrl,
  terrainUrlForMode,
  writeStoredTerrainMode,
} from '../src/maps/terrain.js';

test('resolveTerrainUrl: 默认返回 Re:Earth 端点', () => {
  assert.equal(resolveTerrainUrl({}, ''), REEARTH_TERRAIN_URL);
  assert.equal(
    resolveTerrainUrl({ VITE_TERRAIN_URL: undefined }),
    REEARTH_TERRAIN_URL,
  );
  assert.equal(resolveTerrainUrl({}, '?terrain=on'), REEARTH_TERRAIN_URL);
});

test('resolveTerrainUrl: ?terrain=off 系列都关闭地形', () => {
  for (const flag of ['off', 'OFF', '0', 'false', 'False']) {
    assert.equal(
      resolveTerrainUrl({}, `?terrain=${flag}`),
      null,
      `terrain=${flag} 应关闭`,
    );
  }
});

test('resolveTerrainUrl: ?terrain=local 系列切到本地福州切片', () => {
  for (const flag of ['local', 'LOCAL', 'fuzhou', 'offline']) {
    assert.equal(
      resolveTerrainUrl({}, `?terrain=${flag}`),
      LOCAL_TERRAIN_URL,
      `terrain=${flag} 应走本地切片`,
    );
  }
  // 显式指回远端
  for (const flag of ['reearth', 'remote', 'online']) {
    assert.equal(
      resolveTerrainUrl(
        { VITE_TERRAIN_URL: LOCAL_TERRAIN_URL },
        `?terrain=${flag}`,
      ),
      REEARTH_TERRAIN_URL,
    );
  }
  // 本地切片地址必须是相对路径且以斜杠结尾，否则 Cesium 拼 layer.json 会丢层级
  assert.ok(LOCAL_TERRAIN_URL.startsWith('/'));
  assert.ok(LOCAL_TERRAIN_URL.endsWith('/'));
});

test('resolveTerrainUrl: VITE_TERRAIN_URL 覆盖与空值关闭', () => {
  assert.equal(
    resolveTerrainUrl({ VITE_TERRAIN_URL: 'https://example.com/mesh' }),
    'https://example.com/mesh',
  );
  assert.equal(
    resolveTerrainUrl({ VITE_TERRAIN_URL: '  https://example.com/mesh  ' }),
    'https://example.com/mesh',
  );
  assert.equal(resolveTerrainUrl({ VITE_TERRAIN_URL: '' }), null);
  assert.equal(resolveTerrainUrl({ VITE_TERRAIN_URL: '   ' }), null);
});

test('resolveTerrainUrl: URL 参数优先于 env', () => {
  assert.equal(
    resolveTerrainUrl(
      { VITE_TERRAIN_URL: 'https://example.com/mesh' },
      '?terrain=off',
    ),
    null,
  );
  assert.equal(
    resolveTerrainUrl(
      { VITE_TERRAIN_URL: 'https://example.com/mesh' },
      '?terrain=local',
    ),
    LOCAL_TERRAIN_URL,
  );
});

test('resolveTerrainSelection: 默认 reearth，模式与地址成对', () => {
  assert.deepEqual(resolveTerrainSelection({}, '', null), {
    mode: 'reearth',
    url: REEARTH_TERRAIN_URL,
  });
  assert.equal(terrainUrlForMode('off'), null);
  assert.equal(terrainUrlForMode('local'), LOCAL_TERRAIN_URL);
  assert.equal(terrainUrlForMode('reearth'), REEARTH_TERRAIN_URL);
  assert.equal(terrainUrlForMode('nope'), null);
});

test('resolveTerrainSelection: URL 参数决定模式', () => {
  assert.deepEqual(resolveTerrainSelection({}, '?terrain=off'), {
    mode: 'off',
    url: null,
  });
  for (const flag of ['local', 'fuzhou', 'offline']) {
    assert.deepEqual(
      resolveTerrainSelection({}, `?terrain=${flag}`),
      { mode: 'local', url: LOCAL_TERRAIN_URL },
      flag,
    );
  }
  for (const flag of ['reearth', 'remote', 'online']) {
    assert.equal(
      resolveTerrainSelection({}, `?terrain=${flag}`).mode,
      'reearth',
    );
  }
});

test('resolveTerrainSelection: 记住的选择低于 URL、高于 env', () => {
  // stored 生效，env 被忽略
  assert.equal(
    resolveTerrainSelection(
      { VITE_TERRAIN_URL: 'https://example.com/mesh' },
      '',
      'local',
    ).mode,
    'local',
  );
  // URL 参数仍然最高
  assert.equal(
    resolveTerrainSelection({}, '?terrain=reearth', 'local').mode,
    'reearth',
  );
  // 非法 stored 值被忽略，回落到 env
  assert.equal(
    resolveTerrainSelection(
      { VITE_TERRAIN_URL: 'https://example.com/mesh' },
      '',
      'bogus',
    ).mode,
    'custom',
  );
});

test('resolveTerrainSelection: env 的四种形态', () => {
  assert.equal(resolveTerrainSelection({}, '', null).mode, 'reearth');
  assert.equal(
    resolveTerrainSelection({ VITE_TERRAIN_URL: LOCAL_TERRAIN_URL }, '', null)
      .mode,
    'local',
  );
  assert.equal(
    resolveTerrainSelection({ VITE_TERRAIN_URL: '' }, '', null).mode,
    'off',
  );
  const custom = resolveTerrainSelection(
    { VITE_TERRAIN_URL: '  https://example.com/mesh  ' },
    '',
    null,
  );
  assert.equal(custom.mode, 'custom');
  assert.equal(custom.url, 'https://example.com/mesh');
});

test('地形模式持久化：写入/读取/坏值与异常', () => {
  const memory = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
    };
  };
  const storage = memory();
  assert.equal(readStoredTerrainMode(storage), null);
  assert.equal(writeStoredTerrainMode('local', storage), true);
  assert.equal(storage.getItem(TERRAIN_MODE_STORAGE_KEY), 'local');
  assert.equal(readStoredTerrainMode(storage), 'local');
  assert.equal(writeStoredTerrainMode('bogus', storage), false);
  assert.equal(readStoredTerrainMode(storage), 'local');

  const broken = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('denied');
    },
  };
  assert.equal(readStoredTerrainMode(broken), null);
  assert.equal(writeStoredTerrainMode('off', broken), false);
});

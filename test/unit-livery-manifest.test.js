import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVERY_MANIFEST } from '../src/domain/liveryManifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVERY_DIR = path.join(ROOT, 'public', 'models', 'liveries');

const HAS_LIVERY_ASSETS = existsSync(LIVERY_DIR);

test(
  'livery manifest matches the GLB files on disk',
  {
    skip: HAS_LIVERY_ASSETS
      ? false
      : 'public/models/liveries 不在源码仓库（受限贴图；本地 D:\\FlightWeb 或资产包恢复后生效）',
  },
  () => {
    const families = readdirSync(LIVERY_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const expected = {};
    for (const family of families) {
      const dir = path.join(LIVERY_DIR, family);
      const codes = readdirSync(dir)
        .filter((name) => name.toLowerCase().endsWith('.glb'))
        .filter((name) => statSync(path.join(dir, name)).size >= 1024)
        .map((name) => path.basename(name, path.extname(name)).toUpperCase())
        .sort();
      if (codes.length) expected[family] = codes;
    }

    assert.deepEqual(Object.keys(LIVERY_MANIFEST), Object.keys(expected));
    for (const family of Object.keys(expected)) {
      assert.deepEqual(
        [...LIVERY_MANIFEST[family]].sort(),
        expected[family],
        `${family} livery list is stale`,
      );
    }
    assert.equal(Object.keys(LIVERY_MANIFEST).length, 70);
    assert.equal(
      Object.values(LIVERY_MANIFEST).reduce((n, codes) => n + codes.length, 0),
      4325,
    );
  },
);

test('livery manifest is immutable at the family map level', () => {
  assert.ok(Object.isFrozen(LIVERY_MANIFEST));
});

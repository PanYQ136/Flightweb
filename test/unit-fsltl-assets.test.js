import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isPathInside,
  resolveFsltlBakedRoot,
} from '../server/fsltl-baked.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = path.resolve('D:/FlightWeb/01-运行核心/flight-web');
const LOCK = path.join(ROOT, 'data', 'fsltl-assets.lock.json');

test('baked root prefers the explicit FSLTL_BAKED_ROOT', () => {
  assert.equal(
    resolveFsltlBakedRoot(PROJECT, {
      env: { FSLTL_BAKED_ROOT: 'D:/Custom/baked' },
      exists: () => false,
    }),
    path.resolve('D:/Custom/baked'),
  );
});

test('baked root detects the current 02-成品资产 layout', () => {
  const expected = path.resolve(
    PROJECT,
    '..',
    '..',
    '02-成品资产',
    'out',
    'fsltl-baked',
  );
  assert.equal(
    resolveFsltlBakedRoot(PROJECT, {
      env: {},
      exists: (candidate) => candidate === expected,
    }),
    expected,
  );
});

test('baked root falls back to the legacy sibling layout', () => {
  const legacy = path.resolve(PROJECT, '..', '..', 'out', 'fsltl-baked');
  assert.equal(
    resolveFsltlBakedRoot(PROJECT, {
      env: {},
      exists: (candidate) => candidate === legacy,
    }),
    legacy,
  );
});

test('path containment rejects traversal and sibling prefixes', () => {
  const root = path.resolve('D:/FlightWeb/02-成品资产/out/fsltl-baked');
  assert.equal(isPathInside(root, path.join(root, 'B77W_CCA.glb')), true);
  assert.equal(isPathInside(root, root), true);
  assert.equal(isPathInside(root, path.resolve(root, '..', 'secret.glb')), false);
  assert.equal(
    isPathInside(root, path.resolve(root, '..', 'fsltl-baked-evil', 'x.glb')),
    false,
  );
});

test('asset lock lists both runtime roots and hashes every file', () => {
  const doc = JSON.parse(readFileSync(LOCK, 'utf8'));
  assert.equal(doc.schemaVersion, 1);
  assert.deepEqual(
    doc.roots.map((root) => root.id),
    ['public-fsltl', 'fsltl-baked'],
  );
  assert.equal(
    doc.files.length,
    doc.roots.reduce((sum, root) => sum + root.fileCount, 0),
  );
  const seen = new Set();
  for (const file of doc.files) {
    const key = `${file.root}/${file.path}`;
    assert.equal(seen.has(key), false, `duplicate lock entry: ${key}`);
    seen.add(key);
    assert.ok(Number.isInteger(file.bytes) && file.bytes >= 0, `bad size: ${key}`);
    assert.match(file.sha256, /^[0-9a-f]{64}$/, `bad sha256: ${key}`);
  }
  for (const root of doc.roots) {
    assert.equal(
      doc.files.filter((file) => file.root === root.id).length,
      root.fileCount,
      `${root.id} count mismatch`,
    );
    assert.ok(root.bytes > 0);
    assert.ok(!path.isAbsolute(root.localDir));
  }
});

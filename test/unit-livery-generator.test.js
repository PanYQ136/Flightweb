import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = readFileSync(
  path.join(ROOT, 'tools/build-livery-set.ps1'),
  'utf8',
);

test('livery generator defaults to the surviving B789 wide base', () => {
  assert.match(
    script,
    /\$Base = 'public\\models\\fsltl\\b789\\b789-wide\.glb'/,
    '默认底模必须是实际存在的 b789-wide.glb',
  );
  assert.doesNotMatch(script, /b789-clean\.glb/);
  assert.doesNotMatch(script, /b789-csn\.glb/);
});

test('livery generator fails closed when CSN is absent', () => {
  assert.match(script, /CSN\.glb missing in \$OutDir/);
  assert.match(script, /throw "CSN\.glb missing/);
});

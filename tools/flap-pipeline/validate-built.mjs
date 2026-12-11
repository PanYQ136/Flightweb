import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSET_ROOT, VALIDATOR_PATH } from './pipelinePaths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = ASSET_ROOT;
const OUT = path.join(HERE, 'output', 'validation-report.json');
const argv = process.argv.slice(2);
const files = argv.length
  ? argv
  : fs
      .readdirSync(ROOT)
      .filter((f) => f.endsWith('_hinged.glb'))
      .map((f) => path.join(ROOT, f));

const validator = await import('gltf-validator').catch(() =>
  VALIDATOR_PATH && fs.existsSync(VALIDATOR_PATH)
    ? import(pathToFileURL(VALIDATOR_PATH).href).catch(() => null)
    : null,
);
const report = [];

for (const file of files) {
  if (!fs.existsSync(file)) continue;
  const item = {
    file: path.basename(file),
    errors: null,
    warnings: null,
    infos: null,
    status: 'no_validator',
  };
  if (validator) {
    try {
      const buf = fs.readFileSync(file);
      const result = await validator.validateBytes(new Uint8Array(buf));
      item.errors = result.issues.numErrors;
      item.warnings = result.issues.numWarnings;
      item.infos = result.issues.numInfos;
      item.status = item.errors === 0 ? 'ok' : 'errors';
      item.messages = result.issues.messages
        .filter((m) => m.severity === 0)
        .slice(0, 5);
    } catch (err) {
      item.status = 'failed';
      item.error = String((err && err.message) || err);
    }
  }
  report.push(item);
}

fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
console.table(
  report.map((r) => ({
    file: r.file,
    status: r.status,
    errors: r.errors,
    warnings: r.warnings,
  })),
);
console.log('REPORT', OUT);

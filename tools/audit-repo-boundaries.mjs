#!/usr/bin/env node
/**
 * Repository & runtime security boundary audit (R26).
 *
 * Verifies the parts of the security posture that must never silently drift:
 *   1. No restricted/large/secret paths are tracked by git (public/models,
 *      public/terrain, Bluebell, local env files, OpenSky credentials, keys).
 *   2. .gitignore still ignores local secrets and restricted asset folders.
 *   3. Only `.env.example` is tracked among env files.
 *   4. server.mjs defaults to loopback and keeps /tools behind an opt-in flag.
 *
 * Usage: node tools/audit-repo-boundaries.mjs [--json out.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const checks = [];

function check(label, ok, detail) {
  checks.push({ label, ok: Boolean(ok), detail });
  if (!ok) failures.push(`${label}: ${detail}`);
}

const git = spawnSync('git', ['ls-files', '-z'], {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
if (git.status !== 0) {
  console.error('[boundaries] git ls-files failed (is this a git checkout?)');
  process.stderr.write(git.stderr || '');
  process.exit(1);
}
const tracked = git.stdout.split('\0').filter(Boolean);

const forbiddenPatterns = [
  { label: 'public/models tracked', re: /^public\/models\// },
  { label: 'public/terrain tracked', re: /^public\/terrain\// },
  { label: 'Bluebell path tracked', re: /Bluebell/i },
  { label: '.env.local tracked', re: /^\.env\.local$/ },
  { label: '.env.*.local tracked', re: /^\.env\..*\.local$/ },
  {
    label: 'OpenSky credentials tracked',
    re: /^data\/opensky-credentials\.json$/,
  },
  { label: 'private key tracked', re: /\.(pem|key|p12|pfx)$/i },
];
for (const { label, re } of forbiddenPatterns) {
  const hits = tracked.filter((file) => re.test(file));
  check(label, hits.length === 0, hits.slice(0, 5).join(', ') || 'none');
}

const trackedEnv = tracked.filter((file) => /^\.env(\.|$)/.test(file));
check(
  'tracked env files',
  trackedEnv.length === 1 && trackedEnv[0] === '.env.example',
  trackedEnv.join(', ') || 'none',
);

const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
for (const rule of [
  '.env.local',
  '.env.*.local',
  'data/opensky-credentials.json',
  'public/models/liveries/',
  'public/models/fsltl/tex/',
  'public/models/fsltl/official/',
]) {
  check(
    `.gitignore has ${rule}`,
    gitignore.split(/\r?\n/).some((line) => line.trim() === rule),
    'missing rule',
  );
}

const serverSource = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
check(
  'server default HOST is loopback',
  /const HOST\s*=\s*process\.env\.HOST\s*\|\|\s*'127\.0\.0\.1'/.test(serverSource),
  'default host binding not found',
);
check(
  '/tools requires opt-in flag',
  /isTools\s*&&\s*process\.env\.FLIGHTWEB_EXPOSE_TOOLS\s*!==\s*'1'/.test(
    serverSource,
  ),
  'tools exposure guard not found',
);

for (const row of checks) {
  console.log(
    `[boundaries] ${row.ok ? 'PASS' : 'FAIL'} ${row.label}` +
      (row.ok ? '' : ` — ${row.detail}`),
  );
}

const report = {
  generatedAt: new Date().toISOString(),
  trackedFiles: tracked.length,
  ok: failures.length === 0,
  checks,
  failures,
};
const argIdx = process.argv.indexOf('--json');
if (argIdx > 0 && process.argv[argIdx + 1]) {
  fs.writeFileSync(
    path.resolve(process.argv[argIdx + 1]),
    JSON.stringify(report, null, 2),
  );
}

if (failures.length > 0) {
  console.error(`[boundaries] FAIL (${failures.length})`);
  process.exit(1);
}
console.log(
  `[boundaries] PASS — ${tracked.length} tracked files, restricted paths 0, loopback default + tools opt-in intact`,
);
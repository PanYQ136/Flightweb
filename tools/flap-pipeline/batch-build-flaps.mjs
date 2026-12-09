import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIRS = [path.join(HERE, 'profiles'), path.join(HERE, 'profiles', 'draft')];
const LOG_DIR = path.join(HERE, 'output', 'logs');
const BLENDER = process.env.BLENDER_EXE || 'D:/App/blender.exe';
const SCRIPT = path.join(HERE, 'blender_flap_hinge_generic.py');
const FORCE = process.argv.includes('--force');
const DRAFTS = process.argv.includes('--approve-drafts');
const ONLY = process.argv.filter((a) => a.endsWith('.glb') || a.endsWith('.profile.json'));

fs.mkdirSync(LOG_DIR, { recursive: true });
const profileFiles = PROFILE_DIRS.flatMap((dir) => fs.existsSync(dir)
  ? fs.readdirSync(dir).filter((f) => f.endsWith('.profile.json')).map((f) => path.join(dir, f))
  : []);
const report = [];

for (const profilePath of profileFiles) {
  const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const item = { profile: profilePath, source: path.basename(profile.source || ''), panels: profile.panels?.length || 0 };
  if (ONLY.length && !ONLY.some((x) => item.source.includes(x) || item.profile.includes(x))) continue;
  if (!profile.approved && !DRAFTS) {
    report.push({ profile: item.profile, status: 'skipped_draft', panels: item.panels });
    continue;
  }
  if (fs.existsSync(profile.output) && !FORCE) {
    report.push({ profile: item.profile, status: 'skipped_exists', output: profile.output });
    continue;
  }

  const log = path.join(LOG_DIR, `${path.basename(item.profile, '.profile.json')}.log`);
  const proc = spawnSync(BLENDER, [
    '--background', '--python', SCRIPT, '--', '--profile', item.profile,
  ], { encoding: 'utf8', windowsHide: true });

  fs.writeFileSync(log, `${proc.stdout || ''}\n${proc.stderr || ''}`, 'utf8');
  report.push({
    profile: item.profile,
    status: proc.status === 0 ? 'built' : 'failed',
    exit: proc.status,
    output: profile.output,
    log,
    panels: item.panels,
    tail: (proc.stdout || proc.stderr || '').split(/\r?\n/).slice(-12),
  });
}

const reportPath = path.join(LOG_DIR, 'batch-report.json');
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
for (const r of report) console.log(r.status, path.basename(r.profile), r.panels ?? '');
console.log('REPORT', reportPath);

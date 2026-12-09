/**
 * Local `.env.local` loader for server-side providers.
 *
 * Vite loads `.env.local` for the client, but `server.mjs` is a plain Node
 * process; without this loader the QWeather/Seniverse keys would only exist in
 * the browser-side env namespace (and `VITE_` would expose them if prefixed).
 *
 * Rules: explicit process env always wins; only unset keys are filled; values
 * may be wrapped in single/double quotes; `#` starts a full-line comment.
 * This file is server-only and never imported by the client.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const LINE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

function unquote(value) {
  const v = String(value ?? '').trim();
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  )
    return v.slice(1, -1);
  return v;
}

/** Load `.env.local` under the given root without overriding process env. */
export function loadLocalEnv(root = process.cwd()) {
  const file = join(root, '.env.local');
  if (!existsSync(file)) return false;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = LINE.exec(line);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] != null && process.env[key] !== '') continue;
    process.env[key] = unquote(match[2]);
  }
  return true;
}

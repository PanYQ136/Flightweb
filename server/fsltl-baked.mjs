import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Resolve the local FSLTL baked-livery root.
 *
 * The repository lives at D:\FlightWeb\01-运行核心\flight-web, while generated
 * assets live at D:\FlightWeb\02-成品资产\out\fsltl-baked. Older layouts used
 * D:\FlightWeb\out\fsltl-baked. Prefer the explicit env var, then the current
 * layout, then the legacy sibling, so a checkout can be moved without silently
 * serving 404s for every baked livery.
 */
export function resolveFsltlBakedRoot(
  projectRoot,
  { env = process.env, exists = existsSync } = {},
) {
  const explicit = String(env.FSLTL_BAKED_ROOT || '').trim();
  if (explicit) return path.resolve(explicit);
  const candidates = [
    path.resolve(projectRoot, '..', '..', '02-成品资产', 'out', 'fsltl-baked'),
    path.resolve(projectRoot, '..', '..', 'out', 'fsltl-baked'),
  ];
  return candidates.find((candidate) => exists(candidate)) || candidates[0];
}

/** True when `target` is `root` itself or a descendant, after path resolution. */
export function isPathInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

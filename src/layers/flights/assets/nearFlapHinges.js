let cache = null;
let pending = null;

/** 23 个 B2 铰链族：襟翼/缝翼由 pivot 节点驱动，pose 表不再绑升力面。 */
export const HINGE_FLAP_FAMILIES = new Set([
  'a20n',
  'a306',
  'a30b',
  'a319',
  'a320',
  'a321',
  'a332',
  'a333',
  'a343',
  'a346',
  'b733',
  'b734',
  'b737',
  'b738',
  'b739',
  'b744',
  'b748',
  'b763',
  'b772',
  'bcs1',
  'bcs3',
  'dh8c',
]);

/** 加载 23 族铰链面板表（public/models/fsltl/flap-hinges.json）。 */
export function loadNearFlapHinges() {
  if (cache) return Promise.resolve(cache);
  if (pending) return pending;
  pending = fetch('/models/fsltl/flap-hinges.json', {
    signal: AbortSignal.timeout(8000),
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((json) => {
      cache = json;
      return cache;
    })
    .catch(() => null)
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function nearFlapHingeMeta(family, all = cache) {
  return all?.[String(family || '').toLowerCase()] || null;
}

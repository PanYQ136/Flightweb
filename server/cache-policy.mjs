/**
 * Static cache policy for the self-hosted `server.mjs`.
 *
 * Model and logo files are rewritten in place by the livery/model bake scripts.
 * They must revalidate on every use; otherwise a browser can keep the old GLB
 * for a year and an in-place rebake looks like it did nothing. Built `dist`
 * chunks are content-hashed and can stay immutable.
 */
export function cacheControlFor(path) {
  if (path.endsWith('.html')) return 'no-cache';
  // 地形 layer.json 写了 available 列表，重切一次就会变；不能沿用 1 小时缓存，
  // 否则浏览器拿旧清单去请求新瓦片，表现为局部地形一直不出现。
  // 瓦片本身按 z/x/y 固定，可以照常缓存。
  if (/[\\/]layer\.json$/.test(path)) return 'no-cache';
  if (
    /[\\/]models[\\/]/.test(path) ||
    /[\\/]assets[\\/]logos[\\/]/.test(path)
  ) {
    return 'public, max-age=0, must-revalidate';
  }
  // Vite 的 dist/assets 是内容哈希文件名，可以放心 immutable。
  if (/[\\/]assets[\\/]/.test(path)) {
    return 'public, max-age=31536000, immutable';
  }
  // Cesium is copied by path, not content hash: do not pin it for a year.
  if (/[\\/]cesium[\\/]/.test(path)) {
    return 'public, max-age=86400, must-revalidate';
  }
  return 'public, max-age=3600';
}

/**
 * 瓦片/响应缓存用的真 LRU（P2-x）。此前 tianditu / gibs 的 `remember()` 只在
 * 容量满时删「最早插入」的键，热瓦片被频繁读取也不会刷新位置，命中率随运行
 * 时间衰减。这里在 get 命中时 delete + set 重新入队，让淘汰顺序反映最近使用。
 *
 * @param {number} maxEntries
 */
export function createLruCache(maxEntries) {
  const max = Number(maxEntries) > 0 ? Math.floor(Number(maxEntries)) : 1;
  const map = new Map();
  return {
    get size() {
      return map.size;
    },
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > max) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      return value;
    },
  };
}

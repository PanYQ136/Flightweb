/**
 * 共享解析辅助：把上游 JSON 字段归一为有限数字或 null。
 */

/** 转有限数字；布尔、空串、空白串与非数值一律 null（0 保留）。 */
export function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

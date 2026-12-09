/**
 * E-5：HTML 转义助手。所有经 innerHTML 插入的动态数据（航班号、机型、
 * 机场名、METAR 原文等外部来源）必须先过 esc()；纯静态模板可保留 innerHTML。
 * 与 airportDetail 原内联 esc 同口径（& < > "），另补单引号覆盖属性上下文。
 */
export function esc(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );
}

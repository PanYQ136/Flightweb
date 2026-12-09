/**
 * P1-1 远视角聚合图标：圆底 + 机数，缓存按显示文本复用。
 * 只在远端 LOD（>3,000 km）使用；近/中景仍画单机图标。
 */
const cache = new Map();

export function clusterIcon(count) {
  const n = Math.max(1, Math.round(Number(count) || 0));
  const text = n >= 100 ? '99+' : String(n);
  let uri = cache.get(text);
  if (uri) return uri;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30"><circle cx="15" cy="15" r="13" fill="rgba(4,20,32,0.82)" stroke="#39d7ff" stroke-width="1.4"/><text x="15" y="19.2" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="${
    text.length > 2 ? 9 : 11
  }" font-weight="600" fill="#e8f7ff">${text}</text></svg>`;
  uri = 'data:image/svg+xml;base64,' + btoa(svg);
  cache.set(text, uri);
  return uri;
}

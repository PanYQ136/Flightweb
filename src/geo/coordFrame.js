// @ts-check
/**
 * 显示坐标框架（增强 B）。
 *
 * 数据链路一律 WGS-84；仅当底图本身是 GCJ-02（高德卫星/矢量）时，显示层把
 * 航班/航迹/证据坐标正向偏移到 GCJ-02，消除中国境内底图与航班的固有错位。
 * 相机与请求视场保持 WGS-84（服务端上游按 WGS 查询），不做反向转换。
 *
 * 注意顺序：wgsToGcj(lat, lon) → [lat, lon]，而 Cartesian3.fromDegrees(lon, lat, h)。
 */
import { wgsToGcj } from '../compat/legacyCapabilities.js';

let frame = 'wgs';

/** 'wgs' | 'gcj'；非法值回退 wgs。 */
export function setCoordFrame(next) {
  frame = next === 'gcj' ? 'gcj' : 'wgs';
  return frame;
}

export function getCoordFrame() {
  return frame;
}

/** 显示用 [lat, lon]；wgs 框架下原样返回（零开销路径）。 */
export function displayLatLon(lat, lon) {
  if (frame !== 'gcj') return [lat, lon];
  return wgsToGcj(lat, lon);
}

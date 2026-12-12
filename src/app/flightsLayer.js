/**
 * 应用装配入口（原 src/data/flights.js）。
 *
 * 这里构造默认航班图层单例：surface 服务、source 工厂、军机注册表都在
 * 应用层装配，数据层不再反向 import layers/app。调用方（createFlightsApp、
 * main.js、验收脚本）从本文件取默认实例。
 */
import { defaultSurface } from '../state/surfaceServices.js';
import { createApplicationFlights } from './layers/flights.js';
import { createLegacyFlightsAdapter } from '../layers/flights/legacyFlightsAdapter.js';

import {
  createSourceFor,
  selectFlightSource,
} from '../adapter/flights/sourceFactory.js';
import * as militaryRegistry from '../services/militaryRegistry.js';

/**
 * Source construction now lives in the adapter. Re-export it here so existing
 * callers keep the same API during migration.
 */
export { createSourceFor, selectFlightSource };

const flightsFacade = createApplicationFlights({
  surface: defaultSurface,
  // The app installs its initial live/demo source before the first pump; do
  // not construct a throwaway default source at module load (and parse demo
  // intent twice).
  source: null,
  militaryRegistry,
});
const flightsLayer = createLegacyFlightsAdapter(flightsFacade);
export { TRACKED_MODEL_MAX_PX } from '../layers/flights/policy.js';
// G-2：原 15 个 _...ForTest 转发导出已删除——全仓（src/server/scripts/test/tools）
// grep 确认除本文件定义外零引用；测试一律经 flightsLayer.testing 访问同一组
// 助手（见 layers/flights/testing.js），该通道保持不变。
export const mapAnalystRecord = flightsLayer.mapAnalystRecord;
export default flightsLayer;

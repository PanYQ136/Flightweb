import { createMilitaryRegistry } from '../layers/aircraft/classification.js';
import { createMilitarySource } from '../sources/live/standalone.js';

const registry = createMilitaryRegistry({ source: createMilitarySource() });
export const registerMilitaryIcaos = registry.registerMilitaryIcaos;
export const isMilitaryIcao = registry.isMilitaryIcao;
export const refreshMilitaryRegistryIfStale =
  registry.refreshMilitaryRegistryIfStale;

/** Configure classification from the same source used by the aircraft layer. */
export const configureMilitaryRegistrySource = registry.configureSource;

/**
 * 让分类层跟着当前数据源走。演示态传入 demo 源：它自带 `getIdentities`，
 * 且不会发起任何网络请求，军机分类因此不依赖 `/api/military`。
 */
export function useIdentitySource(source) {
  if (typeof source?.getIdentities !== 'function') return null;
  const release = registry.configureSource(source);
  if (Array.isArray(source.militaryIdentities))
    registry.registerMilitaryIcaos(source.militaryIdentities);
  return release;
}

/** 恢复实时分类源（切回 live 时用）。 */
export function useLiveMilitarySource() {
  return registry.configureSource(createMilitarySource());
}

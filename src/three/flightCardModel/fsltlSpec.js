/**
 * 详情卡 3D 机模 —— FSLTL 近景姿态资产的解析（懒加载模块）。
 *
 * 只有打开「3D 机模」块且 stage 请求 FSLTL 候选时才被动态 import：这里静态
 * import 了 nearAssets.js（带 59 KB 贴图清单 JSON），不能进详情卡主 chunk。
 *
 * 口径（对齐 map 的 nearModelSpec / trackedModelDriver）：
 *   - 机型解析：typeCode 小写 → photoFamily → b787→b789 别名，命中 hasNearAssets；
 *   - 必须存在 family 级 poses 表（没有姿态表的族不做姿态联动，交回旧涂装/底模）；
 *   - textured 族（baked 模式且命中航司整机涂装 GLB）：用整机涂装 GLB，姿态表
 *     优先 liveryPosesUrl（A388 逐涂装 / B789 重映射），否则族级 poses；
 *   - shader 族：官方底模 official/<TYPE>.glb（UV 与 FSLTL 图集同源、节点名与
 *     姿态表一致，内嵌一份官方默认涂装）+ 航司图集 nearLiveryTexUrl 作为 textureUrl；
 *   - 没有官方底模的族返回 null（不回退成白模，直接交回旧涂装/底模）。
 */
import {
  hasNearAssets,
  liveryPosesUrl,
  nearLiveryMode,
  nearLiveryTexUrl,
  nearLiveryUrl,
  nearOfficialBaseAnyUrl,
  nearPosesUrl,
} from '../../layers/flights/assets/nearAssets.js';

function normalizeCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

/**
 * 详情卡 presentation model → FSLTL 近景家族键（拿不到返回 null）。
 *
 * @param {{typeCode?: string|null, photoFamily?: string|null}|null|undefined} detail
 * @returns {string|null}
 */
export function resolveCardNearFamily(detail) {
  const type = String(detail?.typeCode || '')
    .trim()
    .toLowerCase();
  if (type && hasNearAssets(type)) return type;
  const family = String(detail?.photoFamily || '')
    .trim()
    .toLowerCase();
  if (family && hasNearAssets(family)) return family;
  if (family === 'b787' && hasNearAssets('b789')) return 'b789';
  return null;
}

/**
 * @param {{typeCode?: string|null, photoFamily?: string|null, airlineIcao?: string|null, registration?: string|null}|null|undefined} detail
 * @returns {{nearFamily: string, url: string, posesUrl: string, textureUrl: string|null}|null}
 */
export function fsltlCardSpecFor(detail) {
  const nearFamily = resolveCardNearFamily(detail);
  if (!nearFamily) return null;
  const posesUrl = nearPosesUrl(nearFamily);
  if (!posesUrl) return null;
  const airline = normalizeCode(detail?.airlineIcao);
  const registration = detail?.registration || null;
  const mode = nearLiveryMode(nearFamily);
  if (mode !== 'shader') {
    const nativeLivery = nearLiveryUrl(nearFamily, airline, registration);
    if (nativeLivery) {
      return {
        nearFamily,
        url: nativeLivery,
        posesUrl: liveryPosesUrl(nativeLivery, nearFamily) || posesUrl,
        textureUrl: null,
      };
    }
  }
  const official = nearOfficialBaseAnyUrl(nearFamily);
  if (!official) return null;
  return {
    nearFamily,
    url: official,
    posesUrl,
    textureUrl: nearLiveryTexUrl(nearFamily, airline, registration),
  };
}

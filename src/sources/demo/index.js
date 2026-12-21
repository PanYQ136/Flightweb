/**
 * 离线演示数据源（指导文件 §3.6：320 架 / 断网可演示 / 首帧 <3 s）。
 *
 * 与实时源同接口，所以图层、跟踪、查询、验收脚本都不用改：
 * `getSnapshot` 返回的字段集与 `createFlightSource` 完全一致，只多一个
 * `mode: 'demo'` 供状态栏区分（§5.15 禁止演示态显示为 LIVE）。
 */
import { normalizeAircraftTrack, readsbSnapshot } from '../live/aircraft.js';
import { t } from '../../i18n/index.js';
import {
  DEMO_CONTRACT,
  createDemoFleet,
  demoSnapshot,
  demoTrackHistory,
} from './fleet.js';
import { DEMO_ROUTES } from './routes.js';

export function createDemoFlightSource({
  now = () => Date.now(),
  count = 320,
  seed = 0x5eed,
  showcaseTypes = null,
  showcaseAirlines = null,
} = {}) {
  // 相位锚点只取一次：同一个会话内刷新都落在同一条轨道上，不跳帧。
  const startedAt = now();
  const fleet = createDemoFleet({
    count,
    seed,
    showcaseTypes,
    showcaseAirlines,
  });
  return {
    // i18n-ignore: feed source name, replaced by the provider from each snapshot and reported to AI tools
    label: 'Demo fleet',
    mode: 'demo',
    async getSnapshot(_query = {}, { signal } = {}) {
      if (signal?.aborted)
        throw new DOMException('Demo snapshot aborted', 'AbortError');
      const at = now();
      const payload = demoSnapshot({ now: at, startedAt, fleet });
      if (signal?.aborted)
        throw new DOMException('Demo snapshot aborted', 'AbortError');
      return {
        ...readsbSnapshot(payload, {
          // R2：状态栏源名走 i18n，默认 zh-CN 下不再泄漏硬编码中文给 en 用户。
          source: t('Demo fleet (offline synthetic {count} aircraft)', {
            count: fleet.length,
          }),
          coverage: t('synthetic demo fleet — {count} routes', {
            count: DEMO_ROUTES.length,
          }),
          observedAtMs: at,
          now: at,
          stale: false,
        }),
        mode: 'demo',
        status: 200,
        // 帧台账随快照上抛：验收脚本据此断言 30 s 一帧与 5 帧历史，
        // 图层本身不需要消费这些字段。
        frame: payload.frame,
        frameSec: payload.frameSec,
        history: payload.history,
        contract: DEMO_CONTRACT,
        routes: DEMO_ROUTES.map((route) => route.id),
      };
    },
    /**
     * 军航身份清单。实时路径靠 `/api/military` 拉；演示态不能联网，直接把合成
     * 机队里的军机 hex 交出去，分类层因此不必再发任何请求（§3.6 断网可演示）。
     */
    async getIdentities() {
      return fleet.filter((aircraft) => aircraft.military).map((a) => a.hex);
    },
    /** 同步版清单：切源当场就能注册，首帧军机不必等一次异步往返。 */
    militaryIdentities: fleet
      .filter((aircraft) => aircraft.military)
      .map((a) => a.hex),
    async getTrack(reference) {
      // 离线态没有上游历史库：按当前航路时间函数回采整趟当前航段（15 s
      // 一点），直接给跟踪层一条从起点到当前的连续尾迹，避免只靠 30 s
      // 快照累积成折线。
      const rows = demoTrackHistory(fleet, reference, {
        nowMs: now(),
        startedAtMs: startedAt,
      });
      return {
        records: normalizeAircraftTrack(rows),
        // 这是一整段可独立成立的历史，替换本地 30 s 快照累积的种子。
        replace: true,
        complete: false,
      };
    },
  };
}

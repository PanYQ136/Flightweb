/**
 * 详情卡本机收藏/分享历史（localStorage，单机、不上传）。
 *
 * 从 flightDetailCard.js 抽出（R-4）：存储损坏、配额满、隐私模式禁用都
 * 不能阻塞详情卡；所有方法返回纯数据，不碰 DOM。
 */
export const HISTORY_KEY = 'gev:flight-detail-history-v1';

const asArray = (value) => (Array.isArray(value) ? value : []);

export function createFlightHistory(getStorage) {
  const read = () => {
    let parsed = null;
    try {
      parsed = JSON.parse(getStorage()?.getItem(HISTORY_KEY) || 'null');
    } catch {
      parsed = null;
    }
    const favorites = asArray(parsed?.favorites);
    const shares = asArray(parsed?.shares);
    return {
      favorites: favorites.filter((x) => x?.icao && x?.ts).slice(0, 12),
      shares: shares.filter((x) => x?.icao && x?.ts).slice(0, 12),
    };
  };

  const write = (history) => {
    try {
      getStorage()?.setItem(HISTORY_KEY, JSON.stringify(history));
    } catch {
      /* 存储满/被禁用：收藏仍可在本次会话内工作，不阻塞详情卡。 */
    }
  };

  const rememberShare = (entry) => {
    if (!entry?.icao) return;
    const history = read();
    history.shares = [
      entry,
      ...history.shares.filter((x) => x.icao !== entry.icao),
    ].slice(0, 12);
    write(history);
  };

  const isFavorite = (icao) =>
    Boolean(icao && read().favorites.some((x) => x.icao === icao));

  const rememberFavorite = (entry, on) => {
    if (!entry?.icao) return;
    const history = read();
    if (on) {
      history.favorites = [
        entry,
        ...history.favorites.filter((x) => x.icao !== entry.icao),
      ].slice(0, 12);
    } else {
      history.favorites = history.favorites.filter(
        (x) => x.icao !== entry.icao,
      );
    }
    write(history);
  };

  return { read, write, rememberShare, isFavorite, rememberFavorite };
}

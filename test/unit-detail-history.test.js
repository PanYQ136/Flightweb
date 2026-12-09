import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFlightHistory,
  HISTORY_KEY,
} from '../src/ui/flightDetailHistory.js';

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    dump: () => map,
  };
}

test('detail history stores, dedupes and caps favorites/shares', () => {
  const storage = fakeStorage();
  const history = createFlightHistory(() => storage);
  assert.deepEqual(history.read(), { favorites: [], shares: [] });

  history.rememberFavorite({ icao: 'abc123', ts: 1 }, true);
  history.rememberFavorite({ icao: 'def456', ts: 2 }, true);
  assert.equal(history.isFavorite('abc123'), true);
  history.rememberFavorite({ icao: 'abc123', ts: 3 }, true);
  assert.deepEqual(
    history.read().favorites.map((x) => x.icao),
    ['abc123', 'def456'],
    '重新收藏要提到最前，不能重复',
  );
  history.rememberFavorite({ icao: 'abc123', ts: 3 }, false);
  assert.equal(history.isFavorite('abc123'), false);

  for (let i = 0; i < 15; i++) {
    history.rememberShare({ icao: `s${i}`, ts: i + 1 });
  }
  assert.equal(history.read().shares.length, 12, '最多保留 12 条');
});

test('detail history degrades on corrupted JSON and storage failures', () => {
  const storage = fakeStorage({ [HISTORY_KEY]: '{bad json' });
  const history = createFlightHistory(() => storage);
  assert.deepEqual(history.read(), { favorites: [], shares: [] });

  const broken = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('quota');
    },
  };
  const safe = createFlightHistory(() => broken);
  assert.deepEqual(safe.read(), { favorites: [], shares: [] });
  assert.doesNotThrow(() =>
    safe.rememberFavorite({ icao: 'abc123', ts: 1 }, true),
  );
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  spliceTrackedState,
  trackedIcaoFromRequest,
} from '../server/providers/aircraft/trackedTarget.js';
import {
  TRACKED_STALE_CONTACT_SEC,
  trackedLabelStaleActive,
} from '../src/layers/flights/policy.js';

/** 造一个 OpenSky 17 列状态行；index 3/4 是 position/last_contact 的 epoch 秒。 */
function stateRow(icao, contactSec, lat = 26.1, lon = 119.3) {
  return [
    icao,
    'CSZ9703 ',
    'China',
    contactSec,
    contactSec,
    lon,
    lat,
    10_000,
    false,
    800,
    180,
    0,
    null,
    10_000,
    '1000',
    false,
    0,
    0,
  ];
}

test('trackedIcaoFromRequest only accepts a 6-hex icao24', () => {
  assert.equal(
    trackedIcaoFromRequest({ url: '/api/flights?lat=26.1&track=7805E0' }),
    '7805e0',
  );
  assert.equal(trackedIcaoFromRequest({ url: '/api/flights?lat=26.1' }), '');
  assert.equal(
    trackedIcaoFromRequest({ url: '/api/flights?track=../../etc/passwd' }),
    '',
  );
  assert.equal(trackedIcaoFromRequest({ url: '/api/flights?track=7805e' }), '');
});

test('spliceTrackedState leaves the body alone when the target has no live row', () => {
  const body = JSON.stringify({ time: 1, states: [stateRow('7805e0', 10)] });
  assert.deepEqual(spliceTrackedState(body, '7805e0', null), {
    body,
    merged: false,
  });
});

test('spliceTrackedState replaces a stale snapshot row with the live one', () => {
  const body = JSON.stringify({
    time: 1,
    states: [stateRow('7805e0', 10), stateRow('7809d6', 10)],
  });
  const live = stateRow('7805e0', 11, 26.6, 119.9);
  const out = spliceTrackedState(body, '7805e0', live);
  assert.equal(out.merged, true);
  const parsed = JSON.parse(out.body);
  assert.equal(parsed.states.length, 2);
  assert.equal(parsed.states[0][4], 11);
  assert.equal(parsed.states[0][6], 26.6);
  assert.equal(parsed.states[1][0], '7809d6');
});

test('spliceTrackedState appends the target when the bbox missed it', () => {
  const body = JSON.stringify({ time: 1, states: [stateRow('7809d6', 10)] });
  const out = spliceTrackedState(body, '7805e0', stateRow('7805e0', 12));
  assert.equal(out.merged, true);
  const parsed = JSON.parse(out.body);
  assert.deepEqual(
    parsed.states.map((row) => row[0]),
    ['7809d6', '7805e0'],
  );
});

test('spliceTrackedState keeps a newer OpenSky row instead of downgrading', () => {
  const body = JSON.stringify({ time: 1, states: [stateRow('7805e0', 30)] });
  const out = spliceTrackedState(body, '7805e0', stateRow('7805e0', 20));
  assert.equal(out.merged, true);
  assert.equal(out.body, body);
});

test('spliceTrackedState ignores non-JSON and payloads without states', () => {
  for (const body of ['{"error":"boom"}', 'not json'])
    assert.deepEqual(
      spliceTrackedState(body, '7805e0', stateRow('7805e0', 5)),
      {
        body,
        merged: false,
      },
    );
});

test('trackedLabelStaleActive ignores feed-level backoff and follows the contact age', () => {
  const now = 1_800_000_000_000;
  // 连续缺席 / 变暗：立刻 STALE（与旧口径一致）。
  assert.equal(trackedLabelStaleActive({ missing: true, now }), true);
  assert.equal(trackedLabelStaleActive({ staleVisual: true, now }), true);
  // 刚接触过：不 STALE，即使 feed 级 backoff 仍为 true（参数里压根没有它）。
  assert.equal(
    trackedLabelStaleActive({ lastContactEpochMs: now - 10_000, now }),
    false,
  );
  // 阈值前后。
  assert.equal(
    trackedLabelStaleActive({
      lastContactEpochMs: now - (TRACKED_STALE_CONTACT_SEC - 5) * 1000,
      now,
    }),
    false,
  );
  assert.equal(
    trackedLabelStaleActive({
      lastContactEpochMs: now - (TRACKED_STALE_CONTACT_SEC + 5) * 1000,
      now,
    }),
    true,
  );
  // 没有接触时间可依据时不要凭空标 STALE。
  assert.equal(
    trackedLabelStaleActive({ lastContactEpochMs: null, now }),
    false,
  );
});

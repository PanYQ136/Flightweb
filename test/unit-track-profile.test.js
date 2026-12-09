/**
 * Free-source profile/metadata tests.
 *
 * Run:
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-track-profile.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trackProfileSeries } from '../src/data/trackProfile.js';
import { normalizeAdsbFiAircraft } from '../server/providers/aircraft/adsbfi.js';

test('track profile: converts OpenSky path rows and derives speed', () => {
  const t0 = 1_796_220_000;
  const rows = trackProfileSeries({
    path: [
      [t0, 0, 0, 1000, 90, false],
      [t0 + 60, 0, 0.01, 1100, 90, false],
      [t0 + 120, 0, 0.02, 1200, 90, false],
    ],
  });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].tMs, t0 * 1000);
  assert.equal(rows[0].altM, 1000);
  // 赤道 0.01° ≈ 1111.95 m / 60 s ≈ 66.7 km/h
  assert.ok(Math.abs(rows[1].speedKmh - 66.7) < 0.3);
  assert.equal(rows[2].onGround, false);
});

test('track profile: drops bad rows, duplicate times, and preserves null altitude', () => {
  const t0 = 1_796_220_000;
  const rows = trackProfileSeries(
    {
      path: [
        [t0, 0, 0, 1000, 90, false],
        [t0, 0.001, 0.001, 1000, 90, false],
        [t0 + 10, 200, 0, 1000, 90, false],
        [t0 + 20, 0, 0.01, null, 90, false],
        [t0 + 30, 0, 0.02, 1200, 90, false],
        [t0 + 40, 0, 0.03, 1300, 90, true],
      ],
    },
    { maxPoints: 4 },
  );
  assert.equal(rows.length, 4);
  assert.equal(rows[0].tMs, t0 * 1000);
  assert.equal(rows[1].altM, null);
  assert.equal(rows[rows.length - 1].tMs, (t0 + 40) * 1000);
  assert.equal(rows[rows.length - 1].onGround, true);
});

test('adsb.fi aircraft: normalizes only real fields', () => {
  const meta = normalizeAdsbFiAircraft({
    ac: [
      {
        hex: '4010EE',
        r: 'G-EZBZ',
        t: 'A319',
        desc: 'AIRBUS A-319',
        year: '2008',
        ownOp: 'easyJet',
      },
    ],
  });
  assert.deepEqual(meta, {
    hex: '4010ee',
    registration: 'G-EZBZ',
    typeCode: 'A319',
    typeName: 'AIRBUS A-319',
    year: 2008,
    owner: 'easyJet',
    category: null,
    source: 'adsb.fi',
  });
  assert.equal(normalizeAdsbFiAircraft({ ac: [] }), null);
  assert.equal(normalizeAdsbFiAircraft(null), null);
});

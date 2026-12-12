import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPredecessorFlight } from '../src/ui/flightRotationFormat.js';

test('前序航班格式化优先完整航班号与起降机场', () => {
  assert.equal(
    formatPredecessorFlight({
      flightNumber: 'MU5100',
      departureCode: 'PEK',
      arrivalCode: 'SHA',
    }),
    'MU5100 · PEK → SHA',
  );
});

test('仅部分字段时只显示真实字段，不补占位破折号', () => {
  assert.equal(formatPredecessorFlight({ fnum: 'MU5100' }), 'MU5100');
  assert.equal(
    formatPredecessorFlight({ depCode: 'PEK', arrCode: 'SHA' }),
    'PEK → SHA',
  );
  assert.equal(
    formatPredecessorFlight({ flightNumber: 'MU5100', depCode: 'PEK' }),
    'MU5100 · PEK',
  );
});

test('无航班身份的对象回退到摘要；全空对象返回 null', () => {
  assert.equal(
    formatPredecessorFlight({ note: '备降后补班', tailNumber: 'B-1234' }),
    '备降后补班 · B-1234',
  );
  assert.equal(formatPredecessorFlight({}), null);
  assert.equal(formatPredecessorFlight(null), null);
  assert.equal(formatPredecessorFlight('MU5100'), 'MU5100');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { FLIGHTWEB_PORT, resolveFlightWebPort } from '../server/port.mjs';

test('fixed port is 4325', () => {
  assert.equal(FLIGHTWEB_PORT, 4325);
  assert.equal(resolveFlightWebPort({}), 4325);
});

test('legacy PORT no longer moves the service', () => {
  assert.equal(resolveFlightWebPort({ PORT: '8080' }), 4325);
});

test('FLIGHTWEB_TEST_PORT allows an explicit test port', () => {
  assert.equal(resolveFlightWebPort({ FLIGHTWEB_TEST_PORT: '4312' }), 4312);
});

test('FLIGHTWEB_TEST_PORT rejects invalid and canonical values', () => {
  assert.throws(() => resolveFlightWebPort({ FLIGHTWEB_TEST_PORT: '0' }));
  assert.throws(() => resolveFlightWebPort({ FLIGHTWEB_TEST_PORT: '65536' }));
  assert.throws(() => resolveFlightWebPort({ FLIGHTWEB_TEST_PORT: 'abc' }));
  assert.throws(() => resolveFlightWebPort({ FLIGHTWEB_TEST_PORT: '4325' }));
});

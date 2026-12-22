import test from 'node:test';
import assert from 'node:assert/strict';
import { createLazyFlightDetailCard } from '../src/app/lazyFlightDetailCard.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeCard() {
  const calls = { update: [], onClose: [], disposed: 0 };
  return {
    calls,
    api: {
      update(d) {
        calls.update.push(d);
      },
      setOnClose(fn) {
        calls.onClose.push(fn);
      },
      dispose() {
        calls.disposed += 1;
      },
      expanded: true,
      folded: false,
      visible: true,
    },
  };
}

test('lazy detail card: update(null) does not trigger loader', () => {
  let loads = 0;
  const card = createLazyFlightDetailCard(
    {},
    {
      loader: () => {
        loads += 1;
        return {};
      },
    },
  );
  card.update(null);
  assert.equal(loads, 0);
});

test('lazy detail card: concurrent update(A)->update(B) loads once and replays only B', async () => {
  const deferred = createDeferred();
  const fake = createFakeCard();
  let loads = 0;
  const card = createLazyFlightDetailCard(
    {},
    {
      loader: () => {
        loads += 1;
        return deferred.promise;
      },
    },
  );
  card.update({ id: 'A' });
  card.update({ id: 'B' });
  await Promise.resolve();
  assert.equal(loads, 1);
  deferred.resolve({ createFlightDetailCard: () => fake.api });
  await card.whenReady();
  assert.equal(loads, 1);
  assert.deepEqual(fake.calls.update, [{ id: 'B' }]);
});

test('lazy detail card: update(A)->update(null) before resolve replays null', async () => {
  const deferred = createDeferred();
  const fake = createFakeCard();
  const card = createLazyFlightDetailCard(
    {},
    { loader: () => deferred.promise },
  );
  card.update({ id: 'A' });
  card.update(null);
  deferred.resolve({ createFlightDetailCard: () => fake.api });
  await card.whenReady();
  assert.deepEqual(fake.calls.update, [null]);
});

test('lazy detail card: setOnClose before load is forwarded after resolve', async () => {
  const deferred = createDeferred();
  const fake = createFakeCard();
  const onClose = () => {};
  const card = createLazyFlightDetailCard(
    {},
    { loader: () => deferred.promise },
  );
  card.setOnClose(onClose);
  deferred.resolve({ createFlightDetailCard: () => fake.api });
  await card.whenReady();
  assert.deepEqual(fake.calls.onClose, [onClose]);
});

test('lazy detail card: dispose during load skips factory without throwing', async () => {
  const deferred = createDeferred();
  let factoryCalls = 0;
  const card = createLazyFlightDetailCard(
    {},
    { loader: () => deferred.promise },
  );
  card.update({ id: 'A' });
  card.dispose();
  deferred.resolve({
    createFlightDetailCard: () => {
      factoryCalls += 1;
      return createFakeCard().api;
    },
  });
  await card.whenReady();
  assert.equal(factoryCalls, 0);
});

test('lazy detail card: rejected loader invokes onError and allows retry', async () => {
  const errors = [];
  let attempt = 0;
  const fake = createFakeCard();
  const card = createLazyFlightDetailCard(
    {},
    {
      onError: (e) => errors.push(e),
      loader: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('network');
        return { createFlightDetailCard: () => fake.api };
      },
    },
  );
  card.update({ id: 'A' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(errors.length, 1);
  card.update({ id: 'B' });
  await card.whenReady();
  assert.equal(attempt, 2);
  assert.deepEqual(fake.calls.update, [{ id: 'B' }]);
});

test('lazy detail card: getters return false before load', () => {
  const card = createLazyFlightDetailCard(
    {},
    { loader: () => new Promise(() => {}) },
  );
  assert.equal(card.expanded, false);
  assert.equal(card.folded, false);
  assert.equal(card.visible, false);
});

test('lazy detail card: preload:true loads once without calling instance.update()', async () => {
  let loads = 0;
  const fake = createFakeCard();
  const card = createLazyFlightDetailCard(
    {},
    {
      preload: true,
      loader: async () => {
        loads += 1;
        return { createFlightDetailCard: () => fake.api };
      },
    },
  );
  await card.whenReady();
  assert.equal(loads, 1);
  assert.equal(fake.calls.update.length, 0);
});

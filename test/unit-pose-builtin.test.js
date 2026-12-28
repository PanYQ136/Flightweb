import test from 'node:test';
import assert from 'node:assert/strict';
import { createBuiltinAnimDriver } from '../src/layers/flights/aircraftPoseBuiltin.js';

function createMockModel(animNames, { failNames = [] } = {}) {
  const failSet = new Set(failNames);
  const registered = new Map();
  return {
    sceneGraph: {
      components: {
        animations: animNames.map((name) => ({ name })),
      },
    },
    activeAnimations: {
      animateWhilePaused: false,
      add({ name, animationTime }) {
        if (failSet.has(name)) {
          throw new Error(`mock add failed: ${name}`);
        }
        const entry = { name, animationTime, runtimeChannels: [{}] };
        registered.set(name, entry);
        return entry;
      },
    },
    timeOf(name) {
      return registered.get(name)?.animationTime();
    },
  };
}

test('createBuiltinAnimDriver does not pollute animNames or flapBound when add throws', () => {
  const model = createMockModel(
    [
      'libxplanemp/controls/flap_ratio',
      'libxplanemp/controls/slat_ratio',
      'libxplanemp/controls/gear_ratio',
    ],
    { failNames: ['libxplanemp/controls/flap_ratio'] },
  );

  const driver = createBuiltinAnimDriver(model, { family: 'a388' });

  assert.equal(model.activeAnimations.animateWhilePaused, true);
  assert.deepEqual(driver.animNames, [
    'libxplanemp/controls/slat_ratio',
    'libxplanemp/controls/gear_ratio',
  ]);
  assert.equal(driver.animationCount, 2);
  assert.equal(driver.flapBound, 0);
  assert.equal(driver.slatBound, 1);
  assert.equal(driver.nodeCount, 2);
});

test('reset clears closure state so subsequent setLiftPercent does not restore old non-lift targets', () => {
  const model = createMockModel([
    'libxplanemp/controls/flap_ratio',
    'libxplanemp/controls/slat_ratio',
    'libxplanemp/controls/gear_ratio',
    'libxplanemp/controls/speed_brake',
    'libxplanemp/controls/reverser',
    'libxplanemp/controls/door',
  ]);

  const driver = createBuiltinAnimDriver(model, { family: 'a388' });
  driver.setState({
    gear: 0,
    flaps: 0.8,
    slats: 0.9,
    spoiler: 0.7,
    reverser: 0.6,
    doors: 0.4,
  });

  // A388 涂装 gear_ratio：0=收起、1=放下，与运行时 gear 同向。
  assert.equal(model.timeOf('libxplanemp/controls/gear_ratio'), 0);
  assert.equal(model.timeOf('libxplanemp/controls/speed_brake'), 0.7);
  assert.equal(model.timeOf('libxplanemp/controls/reverser'), 0.6);
  assert.equal(model.timeOf('libxplanemp/controls/door'), 0.4);
  driver.setState({ gear: 1 });
  assert.equal(model.timeOf('libxplanemp/controls/gear_ratio'), 1);

  driver.reset();
  driver.setLiftPercent(0.5);

  assert.equal(model.timeOf('libxplanemp/controls/flap_ratio'), 0.5);
  assert.equal(model.timeOf('libxplanemp/controls/slat_ratio'), 0.5);
  assert.equal(model.timeOf('libxplanemp/controls/gear_ratio'), 0);
  assert.equal(model.timeOf('libxplanemp/controls/speed_brake'), 0);
  assert.equal(model.timeOf('libxplanemp/controls/reverser'), 0);
  assert.equal(model.timeOf('libxplanemp/controls/door'), 0);
});

test('A388 gear ratio uses 0=up / 1=down while legacy builtin families stay inverted', () => {
  const names = ['libxplanemp/controls/gear_ratio'];
  const a388Model = createMockModel(names);
  const a388Driver = createBuiltinAnimDriver(a388Model, { family: 'a388' });
  a388Driver.setState({ flaps: 0.5 });
  assert.equal(
    a388Model.timeOf('libxplanemp/controls/gear_ratio'),
    0,
    'A388 omitted gear defaults to retracted',
  );
  a388Driver.setState({ gear: 1 });
  assert.equal(a388Model.timeOf('libxplanemp/controls/gear_ratio'), 1);

  const legacyModel = createMockModel(names);
  const legacyDriver = createBuiltinAnimDriver(legacyModel, {
    family: 'b738',
  });
  legacyDriver.setState({ gear: 0 });
  assert.equal(legacyModel.timeOf('libxplanemp/controls/gear_ratio'), 1);
  legacyDriver.setState({ gear: 1 });
  assert.equal(legacyModel.timeOf('libxplanemp/controls/gear_ratio'), 0);
});

test('builtin driver getters work without relying on this binding', () => {
  const model = createMockModel([
    'libxplanemp/controls/flap_ratio',
    'libxplanemp/controls/slat_ratio',
  ]);
  const driver = createBuiltinAnimDriver(model, { family: 'a388' });
  driver.setLiftPercent(0.3);

  const { liftChannels, flapChannels, slatChannels, flapBound, slatBound } =
    driver;
  assert.equal(liftChannels.length, 2);
  assert.equal(flapChannels.length, 1);
  assert.equal(slatChannels.length, 1);
  assert.equal(flapBound, 1);
  assert.equal(slatBound, 1);
});

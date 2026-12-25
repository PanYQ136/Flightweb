/**
 * UI 入口与边界改造回归：
 *  - 工作台只暴露 6 个真实开关（不再包含不存在的 status-bar / gpu-label）；
 *  - 设备定位统一控制器单飞、广播状态、失败时清空位置；
 *  - 详情卡去掉重复的 Airport 动作，机场入口只保留航线起降点。
 *
 * 单独运行：
 * node --test-concurrency=1 --import ./test/helpers/register-json-hooks.mjs --test test/unit-ui-refinement.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKBENCH_PANELS } from '../src/ui/workbench.js';
import {
  createLocationController,
  locationErrorMessage,
} from '../src/ui/locationController.js';
import { DETAIL_CARD_HTML } from '../src/ui/flightDetailCardContent.js';

test('workbench exposes six real panel switches with unique keys', () => {
  assert.equal(WORKBENCH_PANELS.length, 6);
  const keys = WORKBENCH_PANELS.map((panel) => panel.key);
  assert.equal(new Set(keys).size, 6);
  assert.deepEqual(keys, [
    'flight-status',
    'flight-detail',
    'map-controls',
    'camera-altitude',
    'map-tools',
    'gpu-badge',
  ]);
  assert.ok(!keys.includes('status-bar'));
  assert.ok(!keys.includes('gpu-label'));
  assert.ok(!keys.includes('view3d-badge'));
  for (const panel of WORKBENCH_PANELS) {
    assert.ok(panel.label && panel.note, `panel ${panel.key} has copy`);
  }
});

test('locationErrorMessage maps geolocation codes and fallback', () => {
  const t = (key) => key;
  assert.equal(
    locationErrorMessage({ code: 1 }, t),
    'Location permission denied',
  );
  assert.equal(locationErrorMessage({ code: 2 }, t), 'Location unavailable');
  assert.equal(locationErrorMessage({ code: 3 }, t), 'Location timed out');
  assert.equal(
    locationErrorMessage(new Error('geolocation-unavailable'), t),
    'Location unsupported',
  );
  assert.equal(locationErrorMessage(new Error('other'), t), 'Location failed');
});

test('locationController shares one in-flight locate and broadcasts state', async () => {
  const viewer = {
    calls: [],
    __setUserLocation(value) {
      this.calls.push(value);
    },
  };
  const ctrl = createLocationController({ viewer });
  const events = [];
  const unsubscribe = ctrl.subscribe((state) => events.push(state));
  assert.equal(ctrl.wasAttempted(), false);
  assert.equal(ctrl.isLocating(), false);

  const first = ctrl.locate();
  const second = ctrl.locate({ force: true });
  assert.strictEqual(first, second, 'concurrent locate shares one request');
  assert.equal(ctrl.wasAttempted(), true);
  assert.equal(ctrl.isLocating(), true);
  assert.deepEqual(events.at(-1), { locating: true, attempted: true });

  const result = await first;
  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.equal(ctrl.isLocating(), false);
  assert.deepEqual(events.at(-1), { locating: false, attempted: true });
  assert.deepEqual(viewer.calls, [null]);
  unsubscribe();
});

test('locationController ignores late results after dispose', async () => {
  const viewer = {
    calls: [],
    __setUserLocation(value) {
      this.calls.push(value);
    },
  };
  const ctrl = createLocationController({ viewer });
  const pending = ctrl.locate();
  ctrl.dispose();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.deepEqual(viewer.calls, []);
});

test('flight detail card keeps airport entries only on the route endpoints', () => {
  assert.ok(!DETAIL_CARD_HTML.includes('fd-action-airport'));
  assert.ok(DETAIL_CARD_HTML.includes('fd-route-from'));
  assert.ok(DETAIL_CARD_HTML.includes('fd-route-to'));
  assert.equal(
    (DETAIL_CARD_HTML.match(/class="fd-action fd-action-/g) || []).length,
    5,
  );
});

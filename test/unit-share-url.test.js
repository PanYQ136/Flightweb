import test from 'node:test';
import assert from 'node:assert/strict';
import { buildShareUrl } from '../src/ui/shareUrl.js';

const BASE = 'http://127.0.0.1:4325/?verify=1&cb=123&sel=abc123&replay=def456&hours=72#frag';

test('shareUrl: demo 回放只输出 demo/replay/hours 白名单参数', () => {
  const url = new URL(
    buildShareUrl(BASE, { mode: 'demo', replay: 'a1d001', hours: 6 }),
  );
  assert.equal(url.origin + url.pathname, 'http://127.0.0.1:4325/');
  assert.deepEqual([...url.searchParams.keys()].sort(), [
    'demo',
    'hours',
    'replay',
  ]);
  assert.equal(url.searchParams.get('demo'), '1');
  assert.equal(url.searchParams.get('replay'), 'a1d001');
  assert.equal(url.searchParams.get('hours'), '6');
  assert.equal(url.hash, '');
});

test('shareUrl: demo 页面切到 live 后分享回放不带 demo=1', () => {
  const url = new URL(
    buildShareUrl('http://127.0.0.1:4325/?demo=1&verify=1&cb=9', {
      mode: 'live',
      replay: 'a1d001',
      hours: 72,
    }),
  );
  assert.equal(url.searchParams.has('demo'), false);
  assert.equal(url.searchParams.has('verify'), false);
  assert.equal(url.searchParams.has('cb'), false);
  assert.equal(url.searchParams.get('replay'), 'a1d001');
  assert.equal(url.searchParams.get('hours'), '72');
});

test('shareUrl: 详情卡 sel 不带旧 replay/hours，且按当前模式决定 demo', () => {
  const liveUrl = new URL(
    buildShareUrl(BASE, { mode: 'live', sel: '780abc' }),
  );
  assert.deepEqual([...liveUrl.searchParams.keys()], ['sel']);
  assert.equal(liveUrl.searchParams.get('sel'), '780abc');

  const demoUrl = new URL(
    buildShareUrl('http://127.0.0.1:4325/?replay=a1d001&hours=24', {
      mode: 'demo',
      sel: 'a1d001',
    }),
  );
  assert.deepEqual([...demoUrl.searchParams.keys()].sort(), ['demo', 'sel']);
  assert.equal(demoUrl.searchParams.get('demo'), '1');
  assert.equal(demoUrl.searchParams.get('sel'), 'a1d001');
});

test('shareUrl: 空目标保留路径不带参数，非法 base 不抛错', () => {
  const bare = new URL(buildShareUrl('http://host:4325/app?x=1', {}));
  assert.equal(bare.pathname, '/app');
  assert.equal(bare.search, '');
  const fallback = buildShareUrl('not a url', { mode: 'live', sel: 'abc123' });
  assert.match(fallback, /\?sel=abc123$/);
});
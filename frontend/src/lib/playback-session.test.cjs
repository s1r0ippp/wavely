const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function setup() {
  const storage = new Map();
  const context = { localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) }, console,
    slimTrack: ({ id, source, title }) => ({ id, source, title }) };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'playback-session.js'), 'utf8').replace(/^import .*;\r?\n/m, '').replace(/export function/g, 'function'), context);
  return { context, storage };
}
test('session preserves queue order, selected index and position but strips stream URLs', () => {
  const { context: c, storage } = setup();
  const queue = [{ id: 'a', title: 'A', source: 'youtube', streamUrl: 'secret' }, { id: 'b', title: 'B', source: 'youtube' }];
  c.savePlaybackSession(queue, 1, 42.5);
  const result = c.readPlaybackSession();
  assert.equal(result.index, 1);
  assert.equal(result.position, 42.5);
  assert.equal(result.queue[0].id, 'a');
  assert.ok(![...storage.values()][0].includes('secret'));
});
test('wave mode survives a paused session restore; older sessions remain regular queues', () => {
  const { context: c, storage } = setup();
  const queue = [{ id: 'a', title: 'A', source: 'youtube' }];
  c.savePlaybackSession(queue, 0, 12, { wave: true });
  assert.equal(c.readPlaybackSession().wave, true);
  storage.set('wavely.playback-session.v1', JSON.stringify({ version: 1, queue, index: 0, position: 12 }));
  assert.equal(c.readPlaybackSession().wave, false);
});

test('malformed and unsupported sessions are ignored', () => {
  const { context: c, storage } = setup();
  assert.equal(c.readPlaybackSession(), null);
  storage.set('wavely.playback-session.v1', '{invalid');
  assert.equal(c.readPlaybackSession(), null);
  storage.set('wavely.playback-session.v1', JSON.stringify({ version: 1, queue: [{ id: 'a', title: 'A', source: 'soundcloud' }], index: 0 }));
  assert.equal(c.readPlaybackSession(), null);
});

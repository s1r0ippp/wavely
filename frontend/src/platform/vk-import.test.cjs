const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

test('VK import forwards native progress and cleans up pending subscriptions', async () => {
  const listeners = new Map();
  const cleaned = [];
  const window = {
    __TAURI__: {
      core: { invoke: async () => ({}), convertFileSrc: (p) => p },
      event: { listen: async (name, callback) => {
        listeners.set(name, callback);
        return () => cleaned.push(name);
      } },
    },
    addEventListener() {}, dispatchEvent() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'tauri.js'), 'utf8'), {
    window, document: { addEventListener() {} }, console,
  });
  const events = [];
  const dispose = window.api.onImportProgress((p) => events.push(p));
  const payload = { stage: 'done', found: 2, total: 0, log: 'VK: static HTML' };
  listeners.get('import:progress')({ payload });
  assert.equal(events[0], payload);
  dispose();
  await Promise.resolve();
  assert.ok(cleaned.includes('import:progress'));
  listeners.get('import:progress')({ payload });
  assert.equal(events.length, 1);
});

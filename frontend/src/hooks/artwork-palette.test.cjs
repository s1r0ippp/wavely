const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function setup() {
  const values = new Map();
  const images = [];
  const requests = [];
  const pending = [];
  let effect;
  const module = { exports: {} };
  const { code } = transformSync(fs.readFileSync(path.join(__dirname, 'useArtworkPalette.js'), 'utf8'), { format: 'cjs' });
  vm.runInNewContext(code, {
    module, exports: module.exports, setTimeout, clearTimeout,
    Image: class { constructor() { images.push(this); } },
    CustomEvent: class {},
    document: { documentElement: { style: { setProperty: (key, value) => values.set(key, value), removeProperty: (key) => values.delete(key) } } },
    window: { dispatchEvent() {}, api: { artworkPixels: (url) => { requests.push(url); return new Promise(resolve => pending.push(resolve)); } } },
    require: (name) => name === 'react' ? { useEffect: (callback) => { effect = callback; } } : { APPEARANCE_EVENT: 'appearance', readAppearance: () => ({ theme: 'default' }) },
  });
  return { values, images, requests, pending, run: (cover, theme) => { module.exports.default(cover, theme); return effect(); } };
}
function pixels(red, green, blue) { return Array.from({ length: 24 * 24 }, () => [red, green, blue, 255]).flat(); }

test('CORS failure applies native artwork colors instead of retaining default blue', async () => {
  const ui = setup();
  const cleanup = ui.run('https://i.ytimg.com/cover.jpg', 'default');
  ui.images[0].onerror();
  assert.equal(ui.requests.length, 1);
  ui.pending[0]({ ok: true, pixels: pixels(200, 30, 10) });
  await new Promise(setImmediate);
  assert.equal(ui.values.get('--artwork-panel'), 'rgb(54, 22, 18)');
  assert.equal(ui.values.get('--artwork-accent'), 'rgb(225, 149, 140)');
  cleanup();
});

test('late colors from a previous cover cannot overwrite the current track', async () => {
  const ui = setup();
  const first = ui.run('https://i.ytimg.com/old.jpg', 'default');
  ui.images[0].onerror();
  first();
  const second = ui.run('https://i.ytimg.com/new.jpg', 'default');
  ui.images[1].onerror();
  ui.pending[1]({ ok: true, pixels: pixels(10, 200, 30) });
  await new Promise(setImmediate);
  const current = ui.values.get('--artwork-panel');
  ui.pending[0]({ ok: true, pixels: pixels(200, 30, 10) });
  await new Promise(setImmediate);
  assert.equal(ui.values.get('--artwork-panel'), current);
  second();
});

test('static themes never request or apply artwork colors', () => {
  const ui = setup();
  ui.run('https://i.ytimg.com/cover.jpg', 'gruvbox');
  assert.equal(ui.images.length, 0);
  assert.equal(ui.requests.length, 0);
  assert.equal(ui.values.size, 0);
});

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load() {
  const storage = new Map();
  const window = {
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  const { code } = transformSync(readFileSync(path.join(__dirname, 'audio-fx.js'), 'utf8'), { format: 'cjs' });
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, window, JSON, Math, Number, Object, Array, CustomEvent: class {},
  });
  return { fx: module.exports, storage };
}

test('crossfade is a separate setting from the per-track fade', () => {
  const { fx } = load();
  assert.equal(fx.DEFAULT_FX.crossfade, 0);
  assert.equal(fx.DEFAULT_FX.fade, 0);

  const saved = fx.saveFx({ crossfade: 6 });
  assert.equal(saved.crossfade, 6);
  // Покадровый фейд включённым не стал: это независимые настройки.
  assert.equal(saved.fade, 0);
});

test('night mode is opt-in and independent of normalization', () => {
  const { fx } = load();
  assert.equal(fx.normalizeFx({ normalize: true }).nightMode, false);
  const night = fx.saveFx({ nightMode: true, normalize: false });
  assert.equal(night.nightMode, true);
  assert.equal(night.normalize, false);
  assert.equal(fx.fxActive(night), true);
  assert.equal(fx.normalizeFx({ nightMode: 'true' }).nightMode, false);
});

test('crossfade only accepts the offered durations', () => {
  const { fx } = load();
  assert.equal(fx.normalizeFx({ crossfade: 5 }).crossfade, 0, 'пяти секунд в списке нет');
  assert.equal(fx.normalizeFx({ crossfade: '6' }).crossfade, 0, 'строка не число');
  assert.equal(fx.normalizeFx({ crossfade: 12 }).crossfade, 12);
  assert.equal(fx.normalizeFx({ crossfade: -4 }).crossfade, 0);
  assert.equal(fx.normalizeFx(null).crossfade, 0);
});

test('an older profile without the crossfade key still loads', () => {
  const { fx, storage } = load();
  // Так выглядели настройки до появления кроссфейда.
  storage.set(fx.FX_KEY, JSON.stringify({ eqEnabled: true, preset: 'rock', gains: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], fade: 4 }));
  const read = fx.readFx();
  assert.equal(read.fade, 4);
  assert.equal(read.crossfade, 0);
  assert.equal(read.eqEnabled, true);
});

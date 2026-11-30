const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function setup() {
  const module = { exports: {} };
  const { code } = transformSync(readFileSync(path.join(__dirname, 'playback-volume.js'), 'utf8'), { format: 'cjs' });
  vm.runInNewContext(code, { module, exports: module.exports });
  return module.exports;
}

test('uncaptured elements use native volume and mute independently', () => {
  const api = setup();
  const a = { volume: 0.15, muted: false };
  const b = { volume: 1, muted: false };
  assert.equal(api.getPlaybackVolume(a), 0.15);
  api.setPlaybackVolume(a, 0.001);
  api.setPlaybackMuted(a, true);
  assert.equal(a.volume, 0.001);
  assert.equal(a.muted, true);
  api.setPlaybackVolume(b, 0.5);
  assert.equal(api.getPlaybackVolume(a), 0.001);
  assert.equal(b.volume, 0.5);
  api.setPlaybackMuted(a, false);
  assert.equal(a.volume, 0.001);
  assert.equal(a.muted, false);
});

for (const muted of [false, true]) {
  test(`attach preserves native level and initializes output before unity reset (muted=${muted})`, () => {
    const api = setup();
    let volume = 0.002;
    let mute = muted;
    const output = { gain: { value: 1 } };
    const audio = {
      get volume() { return volume; },
      set volume(value) {
        assert.equal(output.gain.value, muted ? 0 : 0.002, 'gain must be safe before source changes');
        volume = value;
      },
      get muted() { return mute; },
      set muted(value) {
        assert.equal(output.gain.value, muted ? 0 : 0.002);
        mute = value;
      },
    };
    api.attachPlaybackOutput(audio, output);
    assert.equal(volume, 1);
    assert.equal(mute, false);
    assert.equal(api.getPlaybackVolume(audio), 0.002);
    // Reattaching must not read the unity source properties as the desired state.
    const next = { gain: { value: 1 } };
    api.attachPlaybackOutput(audio, next);
    assert.equal(next.gain.value, muted ? 0 : 0.002);
  });
}

test('captured volume and mute affect only output, retaining desired volume while muted', () => {
  const api = setup();
  const audio = { volume: 0.15, muted: false };
  const output = { gain: { value: 1 } };
  api.attachPlaybackOutput(audio, output);
  api.setPlaybackVolume(audio, 0.000001);
  assert.equal(output.gain.value, 0.000001);
  api.setPlaybackMuted(audio, true);
  api.setPlaybackVolume(audio, 0.3);
  assert.equal(output.gain.value, 0);
  assert.equal(api.getPlaybackVolume(audio), 0.3);
  api.setPlaybackMuted(audio, false);
  assert.equal(output.gain.value, 0.3);
  assert.equal(audio.volume, 1);
  assert.equal(audio.muted, false);
});

test('volume is clamped and non-finite values do not change it', () => {
  const api = setup();
  const audio = { volume: 0.15, muted: false };
  api.setPlaybackVolume(audio, 2);
  assert.equal(audio.volume, 1);
  api.setPlaybackVolume(audio, -1);
  assert.equal(audio.volume, 0);
  for (const value of [NaN, Infinity, 'invalid']) api.setPlaybackVolume(audio, value);
  assert.equal(api.getPlaybackVolume(audio), 0);
});

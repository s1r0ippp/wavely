const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function setup() {
  const slots = [];
  const effects = [];
  const timers = new Map();
  let cursor = 0;
  let now = 0;
  let timerId = 0;
  const react = {
    useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
    useState(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof value === 'function' ? value() : value;
      return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useMemo(fn) { const i = cursor++; return slots[i] ??= fn(); },
    useCallback(fn) { cursor++; return fn; },
    useEffect(fn, deps) {
      const i = cursor++;
      const previous = slots[i];
      if (previous && deps.every((dep, j) => Object.is(dep, previous.deps[j]))) return;
      effects.push(() => { previous?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  const cache = new Map();
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename);
    const module = { exports: {} };
    const { code } = transformSync(readFileSync(filename, 'utf8'), { format: 'cjs' });
    vm.runInNewContext(code, {
      module, exports: module.exports, console,
      localStorage: { getItem: () => null, setItem() {} },
      performance: { now: () => now },
      setInterval(fn) { timers.set(++timerId, fn); return timerId; },
      clearInterval(id) { timers.delete(id); },
      require(name) { return name === 'react' ? react : load(path.resolve(path.dirname(filename), `${name}.js`)); },
    });
    cache.set(filename, module.exports);
    return module.exports;
  }
  const api = load(path.join(__dirname, '../lib/playback-volume.js'));
  const useAudio = load(path.join(__dirname, 'useAudio.js')).default;
  const render = () => {
    cursor = 0;
    const result = useAudio();
    effects.splice(0).forEach((fn) => fn());
    return result;
  };
  const element = () => ({
    volume: 1, muted: false, paused: false, src: 'track', currentSrc: 'track',
    duration: 100, buffered: { length: 0 },
    addEventListener() {}, removeEventListener() {},
    pause() { this.paused = true; },
    removeAttribute() { this.src = ''; this.currentSrc = ''; }, load() {},
  });
  let audio = render();
  const a = element();
  const b = element();
  audio.slots[0].current = a;
  audio.slots[1].current = b;
  audio = render();
  return { api, audio, a, b, render, timers, tick(ms) { now += ms; [...timers.values()].forEach((fn) => fn()); } };
}

test('rapid consecutive crossfades do not orphan timers or leave two songs playing', () => {
  const env = setup();
  const { audio, a, b } = env;
  audio.prepareSpare();
  b.src = b.currentSrc = 'second'; b.paused = false;
  audio.commitCrossfade(4);
  env.tick(250);
  audio.prepareSpare();
  a.src = a.currentSrc = 'third'; a.paused = false;
  audio.commitCrossfade(1);
  assert.equal(env.timers.size, 2, 'only the new pair of ramps may remain');
  env.tick(1000);
  assert.equal(env.timers.size, 0);
  assert.equal(b.paused, true, 'previous song must stop');
  assert.equal(b.src, '');
  assert.equal(a.paused, false);
  env.tick(5000);
  assert.equal(a.paused, false, 'an orphaned older ramp must not stop the latest song');
  assert.ok(Math.abs(env.api.getPlaybackVolume(a) - .15) < 1e-12);
  audio.stop();
  assert.equal(a.paused, true);
  assert.equal(b.paused, true);
});

test('manual skips never prepare an overlapping audio element', () => {
  const source = readFileSync(path.join(__dirname, '../App.jsx'), 'utf8');
  assert.match(source, /const overlap = auto && !prepareOnly && !retry && crossfadeRef\.current > 0/);
});

for (const captureIncoming of [false, true]) {
  test(`crossfade ramps desired gain with native spare; mid-ramp attach=${captureIncoming}`, () => {
    const env = setup();
    const { api, audio, a, b } = env;
    const outputA = { gain: { value: 1 } };
    api.attachPlaybackOutput(a, outputA);
    assert.ok(Math.abs(outputA.gain.value - 0.15) < 1e-12);
    assert.equal(audio.prepareSpare(), b);
    assert.equal(b.volume, 0, 'pending native spare starts silent');
    audio.toggleMute();
    env.render();
    assert.equal(b.volume, 0, 'mute must not restore pending spare volume');
    assert.equal(b.muted, true);
    audio.toggleMute();
    env.render();
    assert.equal(b.volume, 0);
    assert.equal(b.muted, false);
    assert.equal(audio.commitCrossfade(1), true);
    assert.equal(audio.audioRef.current, b);
    env.tick(500);
    assert.ok(Math.abs(outputA.gain.value - 0.075) < 1e-12, 'outgoing ramps from desired gain, not unity source');
    assert.ok(Math.abs(b.volume - 0.075) < 1e-12);
    const outputB = { gain: { value: 1 } };
    if (captureIncoming) {
      api.attachPlaybackOutput(b, outputB);
      assert.ok(Math.abs(outputB.gain.value - 0.075) < 1e-12);
      assert.equal(b.volume, 1);
    }
    env.tick(500);
    assert.ok(Math.abs(api.getPlaybackVolume(b) - 0.15) < 1e-12);
    assert.ok(Math.abs((captureIncoming ? outputB.gain.value : b.volume) - 0.15) < 1e-12);
    assert.equal(a.paused, true);
    assert.equal(a.src, '');
    assert.equal(a.volume, 1);
    assert.equal(env.timers.size, 0);
    audio.stop();
    assert.equal(b.paused, true);
    assert.equal(b.src, '');
    assert.ok(Math.abs(api.getPlaybackVolume(a) - 0.15) < 1e-12);
  });
}

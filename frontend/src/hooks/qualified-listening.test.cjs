const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function media(src = 'track-a') {
  const listeners = new Map();
  return {
    src, currentSrc: src, paused: false, seeking: false, ended: false,
    muted: false, readyState: 4, currentTime: 0, playbackRate: 1,
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    emit(name) { for (const fn of listeners.get(name) || []) fn(); },
    listenerCount() { return [...listeners.values()].reduce((sum, set) => sum + set.size, 0); },
  };
}

function setup() {
  let now = 0;
  let cursor = 0;
  let timerId = 0;
  const slots = [];
  const effects = [];
  const timers = new Map();
  const calls = [];
  const audioRef = { current: media() };
  let active = { key: 'a', audio: audioRef.current, url: 'track-a' };
  const props = {
    key: 'a', generation: 0,
    onQualified: (...args) => calls.push(args),
    isCurrentSource: (audio) => active.key === props.key
      && active.audio === audio && active.url === audio.src && active.url === audio.currentSrc,
  };
  const react = {
    useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
    useEffect(fn, deps) {
      const i = cursor++;
      const previous = slots[i];
      if (previous && deps.every((dep, j) => Object.is(dep, previous.deps[j]))) return;
      effects.push(() => {
        previous?.cleanup?.();
        slots[i] = { deps, cleanup: fn() };
      });
    },
  };
  const module = { exports: {} };
  const { code } = transformSync(readFileSync(path.join(__dirname, 'useQualifiedListening.js'), 'utf8'), { format: 'cjs' });
  vm.runInNewContext(code, {
    module, exports: module.exports,
    require(name) { assert.equal(name, 'react'); return react; },
    performance: { now: () => now },
    setInterval(fn, ms) { assert.equal(ms, 1000); timers.set(++timerId, fn); return timerId; },
    clearInterval(id) { timers.delete(id); },
  });
  const render = (updates = {}) => {
    Object.assign(props, updates);
    cursor = 0;
    module.exports.default(audioRef, props.key, props.generation, props.onQualified, props.isCurrentSource);
    effects.splice(0).forEach((effect) => effect());
  };
  render();
  return {
    audioRef, props, calls, timers, render,
    get audio() { return audioRef.current; },
    activate(key, audio, url) { active = { key, audio, url }; },
    tick(ms = 1000, advance = ms / 1000 * audioRef.current.playbackRate) {
      now += ms;
      audioRef.current.currentTime += advance;
      [...timers.values()].forEach((fn) => fn());
    },
    play(seconds) { for (let i = 0; i < seconds; i++) this.tick(); },
    unmount() { slots.forEach((slot) => slot?.cleanup?.()); },
  };
}

test('qualifies at 30 seconds of actual listening and only once', () => {
  const env = setup();
  env.play(29);
  assert.deepEqual(env.calls, []);
  env.play(1);
  assert.deepEqual(env.calls, [['a', 0]]);
  env.play(60);
  assert.equal(env.calls.length, 1);
});

test('fast skips and a one-minute seek do not qualify', () => {
  const env = setup();
  env.play(5);
  env.tick(1000, 60);
  env.play(5);
  env.render({ key: 'b' });
  env.activate('b', env.audio, 'track-b');
  env.audio.src = env.audio.currentSrc = 'track-b';
  env.tick(1000, 0);
  env.play(29);
  assert.equal(env.calls.length, 0);
  env.play(1);
  assert.deepEqual(env.calls, [['b', 0]]);
});

test('pause and seek events exclude gaps even between timer ticks', () => {
  const env = setup();
  env.play(10);
  env.audio.paused = true;
  env.audio.emit('pause');
  env.tick(60000, 0);
  env.audio.paused = false;
  env.audio.emit('play');
  env.play(10);
  env.audio.seeking = true;
  env.audio.emit('seeking');
  env.tick(60000, 60);
  env.audio.seeking = false;
  env.audio.emit('seeked');
  env.play(9);
  assert.equal(env.calls.length, 0);
  env.play(1);
  assert.equal(env.calls.length, 1);
});

test('stalled media with readyState 4 earns no time', () => {
  const env = setup();
  env.play(10);
  env.audio.emit('stalled');
  for (let i = 0; i < 60; i++) env.tick(1000, 0);
  env.play(19);
  assert.equal(env.calls.length, 0);
  env.play(1);
  assert.equal(env.calls.length, 1);
});

for (const rate of [0.5, 2]) {
  test(`rate ${rate} qualifies by elapsed time, not media time`, () => {
    const env = setup();
    env.audio.playbackRate = rate;
    env.audio.emit('ratechange');
    env.play(29);
    assert.equal(env.calls.length, 0);
    env.play(1);
    assert.equal(env.calls.length, 1);
  });
}

for (const [field, value, event] of [
  ['muted', true, 'volumechange'], ['paused', true, 'pause'],
  ['seeking', true, 'seeking'], ['ended', true, 'ended'], ['readyState', 2, 'waiting'],
]) {
  test(`${field} excludes playback time`, () => {
    const env = setup();
    env.play(10);
    const original = env.audio[field];
    env.audio[field] = value;
    env.audio.emit(event);
    env.play(60);
    assert.equal(env.calls.length, 0);
    env.audio[field] = original;
    env.audio.emit('playing');
    env.play(19);
    assert.equal(env.calls.length, 0);
    env.play(1);
    assert.equal(env.calls.length, 1);
  });
}

test('new source for the same key resets progress and qualification', () => {
  const env = setup();
  env.play(20);
  env.audio.src = env.audio.currentSrc = 'track-a-retry';
  env.activate('a', env.audio, 'track-a-retry');
  env.tick(1000, 0);
  env.play(29);
  assert.equal(env.calls.length, 0);
  env.play(1);
  assert.equal(env.calls.length, 1);
  env.audio.emit('loadstart');
  env.audio.emit('playing');
  env.play(30);
  assert.equal(env.calls.length, 2);
});

test('generation restart resets progress even with the same source', () => {
  const env = setup();
  env.play(20);
  env.render({ generation: 1 });
  assert.equal(env.timers.size, 1);
  env.play(29);
  assert.equal(env.calls.length, 0);
  env.play(1);
  assert.deepEqual(env.calls, [['a', 1]]);
});

test('selected key cannot credit outgoing audio while stream resolves', () => {
  const env = setup();
  env.play(20);
  env.render({ key: 'b' });
  env.play(60);
  assert.equal(env.calls.length, 0);
  env.audio.src = env.audio.currentSrc = 'track-b';
  env.activate('b', env.audio, 'track-b');
  env.tick(1000, 0);
  env.play(30);
  assert.deepEqual(env.calls, [['b', 0]]);
});

test('requires a source predicate and uses the latest predicate and callback', () => {
  const env = setup();
  env.render({ isCurrentSource: undefined });
  env.play(60);
  assert.equal(env.calls.length, 0);
  const calls = [];
  env.render({ isCurrentSource: () => true, onQualified: (...args) => calls.push(args) });
  env.tick(1000, 0);
  env.play(20);
  env.render({ onQualified: (...args) => calls.push(['latest', ...args]) });
  env.play(10);
  assert.deepEqual(calls, [['latest', 'a', 0]]);
  assert.equal(env.calls.length, 0);
});

test('element replacement rebinds listeners and resets progress', () => {
  const env = setup();
  const oldAudio = env.audio;
  env.play(20);
  env.audioRef.current = media();
  env.activate('a', env.audio, env.audio.src);
  env.tick(1000, 0);
  assert.equal(oldAudio.listenerCount(), 0);
  env.play(29);
  assert.equal(env.calls.length, 0);
  env.play(1);
  assert.equal(env.calls.length, 1);
  env.unmount();
  assert.equal(env.audio.listenerCount(), 0);
  assert.equal(env.timers.size, 0);
});

test('null key and initially absent audio are supported', () => {
  const env = setup();
  env.render({ key: null });
  assert.equal(env.timers.size, 0);
  env.audioRef.current = null;
  env.render({ key: 'a' });
  env.audioRef.current = media();
  env.activate('a', env.audio, env.audio.src);
  env.tick(1000, 0);
  env.play(30);
  assert.equal(env.calls.length, 1);
});

test('irregular timer cadence counts monotonic elapsed time', () => {
  const env = setup();
  env.tick(12500);
  env.tick(17499);
  assert.equal(env.calls.length, 0);
  env.tick(1);
  assert.equal(env.calls.length, 1);
});

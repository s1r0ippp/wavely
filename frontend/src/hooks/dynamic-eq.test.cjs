const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function setup(sampleRate = 48000) {
  const storage = new Map();
  const listeners = new Map();
  const timers = new Map();
  const contexts = [];
  const document = { hidden: false };
  let current;
  let timerId = 0;
  const react = {
    useState(initial) {
      const owner = current;
      const i = owner.cursor++;
      if (!(i in owner.slots)) owner.slots[i] = typeof initial === 'function' ? initial() : initial;
      return [owner.slots[i], (value) => { owner.slots[i] = value; }];
    },
    useRef(initial) {
      const i = current.cursor++;
      return current.slots[i] ??= { current: initial };
    },
    useCallback(fn) { current.cursor++; return fn; },
    useEffect(effect, deps) {
      const owner = current;
      const i = owner.cursor++;
      const previous = owner.slots[i];
      if (previous && deps.every((dep, index) => Object.is(dep, previous.deps[index]))) return;
      owner.pending.push(() => {
        previous?.cleanup?.();
        owner.slots[i] = { deps, cleanup: effect() };
      });
    },
  };
  const parameter = () => ({ value: 1, setTargetAtTime(value) { this.value = value; } });
  class AudioContext {
    constructor() {
      this.sampleRate = sampleRate;
      this.currentTime = 0;
      this.destination = {};
      this.filters = [];
      contexts.push(this);
    }
    node() {
      return {
        context: this, connections: new Set(), gain: parameter(),
        connect(node) { this.connections.add(node); },
        disconnect(node) { if (node) this.connections.delete(node); else this.connections.clear(); },
      };
    }
    createMediaElementSource(audio) { this.media = audio; this.captures = (this.captures ?? 0) + 1; return this.source = this.node(); }
    createGain() { return this.node(); }
    createBiquadFilter() {
      const node = { ...this.node(), frequency: parameter(), Q: parameter() };
      this.filters.push(node);
      return node;
    }
    createDynamicsCompressor() {
      const node = this.node();
      for (const key of ['threshold', 'knee', 'ratio', 'attack', 'release']) node[key] = parameter();
      return node;
    }
    createAnalyser() {
      const node = this.node();
      node.fftSize = 2048;
      Object.defineProperty(node, 'frequencyBinCount', { get: () => node.fftSize / 2 });
      node.getFloatFrequencyData = (bins) => {
        node.reads = (node.reads ?? 0) + 1;
        for (let i = 0; i < bins.length; i++) {
          const freq = Math.max(1, i) * sampleRate / node.fftSize;
          bins[i] = node.silent || this.media.muted ? -Infinity
                      : -55 - 4 * Math.log2(freq / 1000) + (freq < 180 ? 14 : 0) + 20 * Math.log10(this.media.volume);
        }
      };
      return node;
    }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  }
  const window = {
    AudioContext,
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn); },
    dispatchEvent(event) { for (const fn of listeners.get(event.type) ?? []) fn(event); },
  };
  const cache = new Map();
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename);
    const module = { exports: {} };
    const { code } = transformSync(readFileSync(filename, 'utf8'), { format: 'cjs' });
    vm.runInNewContext(code, {
      module, exports: module.exports, window, document,
      CustomEvent: class { constructor(type) { this.type = type; } },
      setInterval(fn) { timers.set(++timerId, fn); return timerId; },
      clearInterval(id) { timers.delete(id); },
      require(name) {
        if (name === 'react') return react;
        return load(path.resolve(path.dirname(filename), `${name}.js`));
      },
    });
    cache.set(filename, module.exports);
    return module.exports;
  }
  function hook(name) {
    const fn = load(path.join(__dirname, `${name}.js`)).default;
    const owner = { slots: [], cursor: 0, pending: [] };
    return {
      render(...args) {
        current = owner;
        owner.cursor = 0;
        const result = fn(...args);
        owner.pending.splice(0).forEach((effect) => effect());
        return result;
      },
      unmount() { owner.slots.forEach((slot) => slot?.cleanup?.()); },
    };
  }
  const fx = load(path.join(__dirname, '../lib/audio-fx.js'));
  const graph = load(path.join(__dirname, 'useAudioAnalyser.js'));
  const playback = load(path.join(__dirname, '../lib/playback-volume.js'));
  const audioRef = { current: { volume: 1, muted: false, paused: false, addEventListener() {} } };
  return {
    fx, graph, playback, hook, audioRef, contexts, document, timers,
    tick(count = 1) { for (let i = 0; i < count; i++) [...timers.values()].forEach((fn) => fn()); },
  };
}

test('normalization preserves dynamics; only night mode enables compression', () => {
  const env = setup();
  env.fx.saveFx({ normalize: true });
  const hook = env.hook('useAudioAnalyser');
  hook.render(env.audioRef, false, true);
  const context = env.contexts[0];
  const meter = env.graph.getMeterNode(env.audioRef.current);
  let node = [...meter.connections][0];
  for (let i = 0; i < 10; i += 1) node = [...node.connections][0];
  assert.equal(node.ratio.value, 1);
  assert.equal(node.threshold.value, 0);
  env.fx.saveFx({ nightMode: true });
  assert.equal(node.ratio.value, 4);
  assert.equal(node.threshold.value, -24);
  const makeup = [...node.connections][0];
  assert.equal(makeup.gain.value, 1, 'night mode must not add a fixed volume boost');
  env.fx.saveFx({ normalize: true, nightMode: false });
  assert.equal(node.ratio.value, 1);
  hook.unmount();
});

for (const sampleRate of [44100, 48000]) {
  test(`spectral analyser uses the raw signal and resolves bass bands at ${sampleRate} Hz`, () => {
    const env = setup(sampleRate);
    const hook = env.hook('useAudioAnalyser');
    hook.render(env.audioRef, true, true);
    const { analyser } = hook.render(env.audioRef, true, true);
    const meter = env.graph.getMeterNode(env.audioRef.current);
    const tap = env.graph.getTapNode(env.audioRef.current);
    assert.ok(meter.connections.has(analyser), 'measurement must precede EQ and compression');
    assert.ok(!tap.connections.has(analyser));
    const bin = (freq) => Math.floor(freq / sampleRate * analyser.fftSize);
    assert.ok(bin(31) < bin(62) && bin(62) < bin(125), 'bass bands must resolve separately');
    hook.unmount();
    assert.ok(!meter.connections.has(analyser), 'cleanup detaches the measurement branch');
    assert.ok(meter.connections.has(env.contexts[0].filters[0]), 'cleanup preserves playback');
    hook.render(env.audioRef, false, false);
    hook.render(env.audioRef, true, true, 1);
    assert.equal(env.contexts.length, 1, 'reuse the captured media element');
    assert.equal(env.contexts[0].captures, 1);
    hook.unmount();
  });
}

test('low playback volume and mute preserve spectral and loudness input before processing', () => {
  const env = setup();
  const element = env.audioRef.current;
  element.volume = 0.000001;
  env.fx.saveFx({ dynamic: true });
  const audio = env.hook('useAudioAnalyser');
  audio.render(env.audioRef, true, true);
  const { analyser } = audio.render(env.audioRef, true, true);
  const meter = env.graph.getMeterNode(element);
  const fade = env.graph.getFadeNode(element);
  const output = [...fade.connections][0];
  assert.equal(output.gain.value, 0.000001);
  assert.ok(output.connections.has(env.contexts[0].destination));
  assert.ok(!fade.connections.has(env.contexts[0].destination), 'no bypass of playback gain');
  assert.ok(env.contexts[0].source.connections.has(meter), 'LUFS meter receives the source directly');
  const bins = new Float32Array(analyser.frequencyBinCount);
  analyser.getFloatFrequencyData(bins);
  const reference = Array.from(bins);
  const spectral = env.hook('useSpectralAuto');
  spectral.render(analyser, true, 'quiet', true);
  env.tick(4);
  assert.ok(env.fx.readFx().autoAdjust, 'low listening volume must not trip the spectral silence gate');
  env.playback.setPlaybackMuted(element, true);
  env.playback.setPlaybackVolume(element, 0.000000001);
  analyser.getFloatFrequencyData(bins);
  assert.deepEqual(Array.from(bins), reference, 'mute and volume must not attenuate input');
  assert.equal(element.volume, 1);
  assert.equal(element.muted, false);
  assert.equal(output.gain.value, 0);
  env.playback.setPlaybackMuted(element, false);
  assert.equal(output.gain.value, 0.000000001);
  spectral.unmount();
  audio.unmount();
});

test('unknown genre still adjusts the audible EQ while the window is hidden', () => {
  const env = setup();
  env.fx.saveFx({ dynamic: true });
  const audio = env.hook('useAudioAnalyser');
  audio.render(env.audioRef, true, true);
  const { analyser } = audio.render(env.audioRef, true, true);
  const genre = env.hook('useGenreEq');
  genre.render({ id: 'one', title: 'Untitled', artist: 'Unknown' }, '', true);
  assert.equal(env.fx.readFx().autoGenre, null);
  const spectral = env.hook('useSpectralAuto');
  spectral.render(analyser, true, 'one', true);
  env.document.hidden = true;
  env.tick(3);
  assert.equal(env.fx.readFx().autoAdjust, null);
  env.tick();
  const adjustment = Array.from(env.fx.readFx().autoAdjust);
  assert.ok(adjustment[2] < 0, 'excess bass should be attenuated');
  assert.equal(adjustment[9], 0, 'the highest band stays untouched');
  assert.ok(env.contexts[0].filters[2].gain.value < 0, 'the correction reaches the audio graph');
  env.tick(20);
  assert.deepEqual(Array.from(env.fx.readFx().autoAdjust), adjustment, 'own EQ must not feed back into measurement');
  spectral.render(analyser, true, 'one', false);
  const reads = analyser.reads;
  env.tick(5);
  assert.equal(analyser.reads, reads, 'pause stops sampling');
  assert.deepEqual(Array.from(env.fx.readFx().autoAdjust), adjustment, 'pause retains the correction');
  spectral.render(analyser, true, 'two', true);
  assert.equal(env.fx.readFx().autoAdjust, null, 'new track resets measurements');
  analyser.silent = true;
  env.tick(5);
  assert.equal(env.fx.readFx().autoAdjust, null, 'silence must not produce a correction');
  analyser.silent = false;
  env.tick(4);
  assert.ok(env.fx.readFx().autoAdjust);
  spectral.render(analyser, false, 'two', true);
  assert.equal(env.fx.readFx().autoAdjust, null);
  assert.equal(env.timers.size, 0);
  assert.ok(env.contexts[0].filters.every((filter) => filter.gain.value === 0));
  spectral.unmount();
  genre.unmount();
  audio.unmount();
});

test('genre and spectral curves combine and disabling dynamic restores the manual curve', () => {
  const env = setup();
  const gains = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  env.fx.saveFx({ dynamic: true, eqEnabled: true, gains });
  const audio = env.hook('useAudioAnalyser');
  audio.render(env.audioRef, true, true);
  const { analyser } = audio.render(env.audioRef, true, true);
  const genre = env.hook('useGenreEq');
  genre.render({ id: 'one', title: 'Phonk', artist: '' }, '', true);
  assert.equal(env.fx.readFx().autoGenre, 'phonk');
  assert.equal(env.contexts[0].filters[0].gain.value, 6);
  const spectral = env.hook('useSpectralAuto');
  spectral.render(analyser, true, 'one', true);
  env.tick(4);
  const fx = env.fx.readFx();
  assert.equal(env.contexts[0].filters[0].gain.value, Math.round((6 + fx.autoAdjust[0]) * 10) / 10);
  env.fx.saveFx({ ...fx, dynamic: false });
  assert.deepEqual(env.contexts[0].filters.map((filter) => filter.gain.value), gains);
  spectral.unmount();
  genre.unmount();
  audio.unmount();
});

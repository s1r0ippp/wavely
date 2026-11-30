const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const { code } = transformSync(readFileSync(path.join(__dirname, 'WaveVisualizer.jsx'), 'utf8'), {
  loader: 'jsx', format: 'cjs', jsx: 'automatic',
});

function mount({ intersection = true, hidden = false, reducedMotion = false } = {}) {
  const frames = new Map();
  const effects = [];
  const listeners = () => {
    const handlers = new Map();
    return {
      handlers,
      addEventListener: (name, fn) => handlers.set(name, fn),
      removeEventListener: (name, fn) => {
        assert.equal(handlers.get(name), fn);
        handlers.delete(name);
      },
      emit: (name) => handlers.get(name)?.(),
    };
  };
  let draws = 0;
  let reads = 0;
  let writes = 0;
  let nextFrame = 0;
  let unsubscribed = false;
  let appearance;
  let resizeObserver;
  let visibilityObserver;
  const bounds = { width: 300, height: 120 };
  const context = {
    fillRect: () => { draws += 1; },
    clearRect() {}, setTransform() {}, beginPath() {}, moveTo() {}, arc() {}, fill() {},
  };
  const canvas = { getContext: () => context, getBoundingClientRect: () => bounds };
  for (const dimension of ['width', 'height']) {
    let value = 0;
    Object.defineProperty(canvas, dimension, {
      get: () => value,
      set: (next) => { writes += 1; value = next; },
    });
  }
  const motion = { ...listeners(), matches: reducedMotion };
  const window = {
    ...listeners(), devicePixelRatio: 1,
    matchMedia: () => motion,
    requestAnimationFrame: (fn) => { frames.set(++nextFrame, fn); return nextFrame; },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const document = {
    ...listeners(), hidden,
    createElement: () => ({ getContext: () => ({
      canvas: {}, fillRect() {},
      getImageData: () => ({ data: [183, 163, 255, 255] }),
    }) }),
  };
  class ResizeObserver {
    constructor(callback) { this.callback = callback; resizeObserver = this; }
    observe(target) { assert.equal(target, canvas); }
    disconnect() { this.disconnected = true; }
  }
  class IntersectionObserver {
    constructor(callback) { this.callback = callback; visibilityObserver = this; }
    observe(target) { assert.equal(target, canvas); }
    disconnect() { this.disconnected = true; }
  }
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, window, document, ResizeObserver,
    IntersectionObserver: intersection ? IntersectionObserver : undefined,
    getComputedStyle: () => ({ getPropertyValue: () => '#b7a3ff' }),
    require: (name) => {
      if (name === 'react') return {
        useRef: (initial) => ({ current: initial === null ? canvas : initial }),
        useEffect: (effect) => effects.push(effect),
      };
      if (name === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null };
      if (name === '../lib/page-activity') return { isPageHidden: () => document.hidden, isPageBlurred: () => false };
      if (name === '../lib/appearance') return {
        subscribeAppearance: (callback) => {
          appearance = callback;
          callback({ theme: 'dark' });
          return () => { unsubscribed = true; };
        },
      };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  module.exports.default({
    analyser: {
      frequencyBinCount: 32, fftSize: 64, context: { sampleRate: 48000 },
      getByteFrequencyData: (samples) => { reads += 1; samples.fill(128); },
    },
    isPlaying: true,
  });
  const cleanups = effects.map((effect) => effect());
  return {
    frames, window, document, motion, canvas, bounds,
    get draws() { return draws; },
    get reads() { return reads; },
    get writes() { return writes; },
    get unsubscribed() { return unsubscribed; },
    get resizeObserver() { return resizeObserver; },
    get visibilityObserver() { return visibilityObserver; },
    intersect: (visible) => visibilityObserver.callback([{ target: canvas, isIntersecting: visible }]),
    theme: () => appearance({ theme: 'amoled' }),
    step: (now) => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(now));
    },
    unmount: () => cleanups.forEach((cleanup) => cleanup?.()),
  };
}

test('offscreen pauses RAF, drawing and analyser reads; visible resumes one 60 Hz loop', () => {
  const wave = mount();
  assert.equal(wave.frames.size, 1);
  wave.step(0);
  wave.intersect(false);
  const draws = wave.draws;
  const reads = wave.reads;
  assert.equal(wave.frames.size, 0);
  wave.theme();
  wave.window.emit('resize');
  wave.motion.emit('change');
  wave.document.emit('visibilitychange');
  wave.step(10000);
  assert.equal(wave.frames.size, 0);
  assert.equal(wave.draws, draws);
  assert.equal(wave.reads, reads);

  wave.intersect(true);
  wave.intersect(true);
  assert.equal(wave.frames.size, 1);
  const resumedDraws = wave.draws;
  wave.step(10000);
  wave.step(10000 + 1000 / 60);
  wave.step(10000 + 2000 / 60);
  assert.equal(wave.draws, resumedDraws + 3);
  wave.step(10000 + 2000 / 60 + 1);
  assert.equal(wave.draws, resumedDraws + 3);
  assert.equal(wave.frames.size, 1);
  wave.unmount();
});

test('document visibility and intersection must both allow animation, including reduced motion', () => {
  const wave = mount({ hidden: true, reducedMotion: true });
  assert.equal(wave.frames.size, 0);
  wave.intersect(false);
  wave.document.hidden = false;
  wave.document.emit('visibilitychange');
  assert.equal(wave.frames.size, 0);
  wave.intersect(true);
  assert.equal(wave.frames.size, 1);
  const draws = wave.draws;
  wave.step(0);
  wave.step(1000 / 60);
  assert.equal(wave.draws, draws + 2);
  wave.document.hidden = true;
  wave.document.emit('visibilitychange');
  assert.equal(wave.frames.size, 0);
  wave.intersect(false);
  wave.intersect(true);
  assert.equal(wave.frames.size, 0);
  wave.document.hidden = false;
  wave.document.emit('visibilitychange');
  assert.equal(wave.frames.size, 1);
  wave.unmount();
});

test('resize only assigns changed rounded DPR dimensions', () => {
  const wave = mount();
  const writes = wave.writes;
  wave.window.emit('resize');
  wave.resizeObserver.callback();
  assert.equal(wave.writes, writes);
  wave.bounds.width += 0.1;
  wave.window.emit('resize');
  assert.equal(wave.writes, writes);
  wave.bounds.width = 320;
  wave.resizeObserver.callback();
  assert.equal(wave.writes, writes + 1);
  wave.window.devicePixelRatio = 2;
  wave.window.emit('resize');
  assert.equal(wave.canvas.width, 480);
  assert.equal(wave.canvas.height, 180);
  assert.equal(wave.writes, writes + 3);
  wave.window.emit('resize');
  assert.equal(wave.writes, writes + 3);
  wave.unmount();
});

test('cleanup releases observers, RAF and listeners and ignores queued observer callbacks', () => {
  const wave = mount();
  wave.unmount();
  assert.equal(wave.frames.size, 0);
  assert.equal(wave.resizeObserver.disconnected, true);
  assert.equal(wave.visibilityObserver.disconnected, true);
  assert.equal(wave.window.handlers.size, 0);
  assert.equal(wave.document.handlers.size, 0);
  assert.equal(wave.motion.handlers.size, 0);
  assert.equal(wave.unsubscribed, true);
  wave.intersect(false);
  wave.intersect(true);
  assert.equal(wave.frames.size, 0);
});

test('without IntersectionObserver the existing visible animation still runs', () => {
  const wave = mount({ intersection: false });
  const draws = wave.draws;
  wave.step(0);
  wave.step(1000 / 60);
  assert.equal(wave.draws, draws + 2);
  assert.equal(wave.frames.size, 1);
  wave.unmount();
});

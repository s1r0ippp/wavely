const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// useAudio.js — React-хук, но константы скорости и формат подписи от React не зависят:
// грузим файл без импорта, чтобы проверить именно публичный контракт.
function setup() {
  const storage = new Map();
  const context = { localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) }, console };
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, 'useAudio.js'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/export default function/g, 'function')
    .replace(/export const/g, 'const');
  // const в vm живёт в лексической области: наружу отдаём явно.
  vm.runInContext(`${source}\nglobalThis.PLAYBACK_RATES = PLAYBACK_RATES; globalThis.formatRate = formatRate;`, context);
  return { context, storage };
}

function hookSetup() {
  const { context } = setup();
  const effects = [];
  const timers = new Set();
  let serial = 0;
  Object.assign(context, {
    useRef: (current) => ({ current }), useMemo: (fn) => fn(), useCallback: (fn) => fn,
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: (fn) => effects.push(fn),
    setPlaybackVolume: (element, volume) => { element.volume = volume; },
    setPlaybackMuted: () => {}, getPlaybackVolume: (element) => element.volume,
    performance: { now: () => 0 },
    setInterval: () => { timers.add(++serial); return serial; },
    clearInterval: (id) => timers.delete(id),
  });
  const audio = context.useAudio();
  const node = () => ({ src: 'stream', currentSrc: 'stream', paused: false, volume: 1,
    duration: 100, buffered: { length: 0 },
    pause() { this.paused = true; }, removeAttribute() { this.src = ''; }, load() {},
    addEventListener() {}, removeEventListener() {},
  });
  const nodes = [node(), node()];
  audio.slots.forEach((ref, i) => { ref.current = nodes[i]; });
  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
  return { audio, nodes, timers, cleanup: () => cleanups.forEach((fn) => fn()) };
}

test('unmount cancels active crossfade intervals and releases both sources', () => {
  const { audio, nodes, timers, cleanup } = hookSetup();
  audio.prepareSpare();
  audio.commitCrossfade(2);
  assert.equal(timers.size, 2);
  cleanup();
  assert.equal(timers.size, 0);
  for (const node of nodes) {
    assert.equal(node.paused, true);
    assert.equal(node.src, '');
  }
});

test('toggle handles a rejected play promise without an unhandled rejection', async () => {
  const { audio, nodes, cleanup } = hookSetup();
  nodes[0].paused = true;
  nodes[0].play = () => Promise.reject(Object.assign(new Error('replaced'), { name: 'AbortError' }));
  audio.toggle();
  await new Promise(setImmediate);
  cleanup();
});

test('speed steps are the six offered rates and include normal speed', () => {
  const { context: c } = setup();
  assert.deepEqual([...c.PLAYBACK_RATES], [0.5, 0.75, 1, 1.25, 1.5, 2]);
  assert.ok(c.PLAYBACK_RATES.includes(1));
});

test('rate label drops trailing zeros but keeps quarters', () => {
  const { context: c } = setup();
  assert.equal(c.formatRate(1), '1×');
  assert.equal(c.formatRate(2), '2×');
  assert.equal(c.formatRate(0.75), '0.75×');
  assert.equal(c.formatRate(1.25), '1.25×');
  assert.equal(c.formatRate(0.5), '0.5×');
});

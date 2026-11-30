const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load(storage = new Map()) {
  const events = [];
  let failWrites = false;
  const window = {
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        if (failWrites) throw new Error('Storage unavailable');
        storage.set(key, value);
      },
      removeItem: (key) => storage.delete(key),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (event) => events.push(event),
  };
  const { code } = transformSync(readFileSync(path.join(__dirname, 'loudness.js'), 'utf8'), { format: 'cjs' });
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, window, JSON, Math, Number, Object, Array,
        CustomEvent: class { constructor(type) { this.type = type; } },
  });
  return { loudness: module.exports, storage, events, fail: () => { failWrites = true; } };
}

test('gain pulls quiet and loud tracks toward the target and stays bounded', () => {
  const { loudness } = load();
  assert.equal(loudness.gainForDb(-18), 0);
  assert.equal(loudness.gainForDb(-24), 6);
  assert.equal(loudness.gainForDb(-6), -12);
  // Цели за краями диапазона обрезаются, а не применяются целиком.
  assert.equal(loudness.gainForDb(-60), loudness.MAX_BOOST_DB);
  assert.equal(loudness.gainForDb(0), loudness.MAX_CUT_DB);
  assert.equal(loudness.gainForDb(NaN), 0);
});

test('RMS to dBFS matches the reference level and ignores empty samples', () => {
  const { loudness } = load();
  assert.equal(Math.round(loudness.dbFromSquares(1, 1)), 0);
  // Среднеквадратичное 0,1 — это −20 дБFS.
  assert.equal(Math.round(loudness.dbFromSquares(0.01, 1)), -20);
  assert.ok(Number.isNaN(loudness.dbFromSquares(0, 0)));
  assert.ok(Number.isNaN(loudness.dbFromSquares(0, 10)));
});

const measurement = (patch = {}) => ({ lufs: -24, peakDb: -10, seconds: 10, complete: false, ...patch });
const plain = (value) => JSON.parse(JSON.stringify(value));

test('LUFS gain targets -18 with boost/cut limits and peak safety', () => {
  const { loudness: l } = load();
  assert.equal(l.TARGET_LUFS, -18);
  assert.equal(l.gainForLoudness(-18, -8), 0);
  assert.equal(l.gainForLoudness(-24, -10), 6);
  assert.equal(l.gainForLoudness(-60, -40), 9);
  assert.equal(l.gainForLoudness(0, -20), -12);
  assert.equal(l.gainForLoudness(-30, -3), 1);
  assert.equal(l.gainForLoudness(-30, 0), -2);
  assert.equal(l.gainForLoudness(-30, 15), -17, 'peak safety overrides the cut floor');
  const gain = l.gainForLoudness(-30, -2.04);
  assert.ok(gain <= 0.04 + 1e-12, 'rounding must not consume peak headroom');
  for (const peak of [undefined, null, NaN, Infinity, '−10']) {
    assert.equal(l.gainForLoudness(-30, peak), 0);
    assert.equal(l.gainForLoudness(-10, peak), -8);
  }
  for (const lufs of [undefined, null, NaN, Infinity, '-24']) {
    assert.equal(l.gainForLoudness(lufs, -10), 0);
  }
});

test('structured measurements survive reload, dedupe writes and clear with an event', () => {
  const { loudness: l, storage, events } = load();
  assert.equal(l.savedMeasurement('youtube:abc'), null);
  assert.equal(l.savedGain('youtube:abc'), null);
  l.rememberMeasurement('youtube:abc', measurement());
  l.rememberMeasurement('youtube:abc', measurement());
  const expected = { version: 2, ...measurement(), gainDb: 6 };
  assert.deepEqual(plain(l.savedMeasurement('youtube:abc')), expected);
  assert.deepEqual(plain(l.readLoudness()), { 'youtube:abc': expected });
  assert.equal(l.savedGain('youtube:abc'), 6);
  assert.equal(l.loudnessCount(), 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, l.LOUDNESS_EVENT);
  assert.deepEqual(plain(load(storage).loudness.savedMeasurement('youtube:abc')), expected);
  l.forgetLoudness();
  assert.equal(storage.has(l.LOUDNESS_KEY), false);
  assert.equal(l.loudnessCount(), 0);
  assert.equal(events.length, 2);
  assert.equal(events[1].type, l.LOUDNESS_EVENT);
});

test('v1 RMS values are ignored, never migrated into LUFS entries', () => {
  const { loudness: l, storage } = load();
  assert.equal(l.LOUDNESS_KEY, 'wavely.loudness.v3');
    storage.set('wavely.loudness.v2', JSON.stringify({ 'old:volume-dependent': { version: 2, ...measurement(), gainDb: 6 } }));
    assert.equal(l.savedMeasurement('old:volume-dependent'), null);
  storage.set('wavely.loudness.v1', JSON.stringify({ track: 6 }));
  assert.equal(l.savedMeasurement('track'), null);
  assert.equal(l.loudnessCount(), 0);
  l.rememberMeasurement('track', measurement());
  assert.equal(l.savedGain('track'), 6);
  l.forgetLoudness();
  assert.equal(storage.get('wavely.loudness.v1'), '{"track":6}');
  assert.equal(l.savedGain('track'), null);
});

test('corrupt storage and invalid structured fields are rejected', () => {
  const { loudness: l, storage } = load();
  for (const broken of ['{', 'null', '[]', '"broken"', '42']) {
    storage.set(l.LOUDNESS_KEY, broken);
    assert.deepEqual(plain(l.readLoudness()), {});
  }
  const valid = { version: 2, ...measurement(), gainDb: 6 };
  const patches = [
    { version: 1 }, { version: '2' }, { version: undefined },
    { lufs: null }, { lufs: '-24' }, { lufs: -121 }, { lufs: 13 },
    { peakDb: '-10' }, { peakDb: -121 }, { peakDb: 25 }, { peakDb: undefined },
    { seconds: -1 }, { seconds: '10' }, { seconds: null }, { seconds: 1e30 },
    { complete: 1 }, { complete: 'false' }, { complete: undefined },
    { gainDb: null }, { gainDb: '6' }, { gainDb: 10 }, { gainDb: -200 },
  ];
  const seeded = { valid, numeric: 6, array: [], missing: {}, nil: null, '': valid };
  patches.forEach((patch, i) => { seeded[`invalid:${i}`] = { ...valid, ...patch }; });
  storage.set(l.LOUDNESS_KEY, JSON.stringify(seeded));
  assert.deepEqual(plain(l.readLoudness()), { valid });
  assert.equal(l.loudnessCount(), 1);
  for (const key of ['toString', 'constructor', '__proto__', '', null, 42]) {
    assert.equal(l.savedMeasurement(key), null);
  }
});

test('writes validate measurements and allow null peaks without boosting', () => {
  const { loudness: l, events } = load();
  for (const invalid of [null, {}, measurement({ lufs: NaN }), measurement({ peakDb: Infinity }),
    measurement({ seconds: Infinity }), measurement({ complete: 0 }), measurement({ lufs: -121 })]) {
    assert.doesNotThrow(() => l.rememberMeasurement('track', invalid));
  }
  l.rememberMeasurement('', measurement());
  l.rememberMeasurement(42, measurement());
  assert.equal(events.length, 0);
  l.rememberMeasurement('track', measurement({ peakDb: null }));
  assert.equal(l.savedMeasurement('track').peakDb, null);
  assert.equal(l.savedGain('track'), 0);
  l.rememberMeasurement('__proto__', measurement());
  assert.equal(l.savedGain('__proto__'), 6);
});

test('partial updates can become complete but cannot overwrite a complete entry', () => {
  const { loudness: l, events } = load();
  l.rememberMeasurement('track', measurement());
  l.rememberMeasurement('track', measurement({ seconds: 20, lufs: -23 }));
  assert.equal(l.savedMeasurement('track').seconds, 20);
  assert.equal(l.savedGain('track'), 5);
  l.rememberMeasurement('track', measurement({ seconds: 30, complete: true }));
  const completed = plain(l.savedMeasurement('track'));
  l.rememberMeasurement('track', measurement({ seconds: 40, lufs: -30 }));
  assert.deepEqual(plain(l.savedMeasurement('track')), completed);
  assert.equal(events.length, 3);
  l.rememberMeasurement('track', measurement({ seconds: 35, complete: true, lufs: -22 }));
  assert.equal(l.savedGain('track'), 4);
  assert.equal(l.savedMeasurement('track').complete, true);
});

test('a full cache evicts the oldest key without evicting on updates', () => {
  const { loudness: l, storage } = load();
  const seeded = {};
  for (let i = 0; i < l.MAX_CACHED; i += 1) seeded[`k:${i}`] = { version: 2, ...measurement(), gainDb: 6 };
  storage.set(l.LOUDNESS_KEY, JSON.stringify(seeded));
  l.rememberMeasurement('k:0', measurement({ seconds: 20 }));
  assert.equal(l.loudnessCount(), l.MAX_CACHED);
  assert.equal(l.savedGain('k:1'), 6);
  l.rememberMeasurement('k:new', measurement({ lufs: -20 }));
  assert.equal(l.savedGain('k:new'), 2);
  assert.equal(l.savedGain('k:0'), null);
  assert.equal(l.savedGain('k:1'), 6);
  assert.equal(l.loudnessCount(), l.MAX_CACHED);
  assert.equal(Object.keys(JSON.parse(storage.get(l.LOUDNESS_KEY))).length, l.MAX_CACHED);
  seeded['k:overflow'] = { version: 2, ...measurement(), gainDb: 6 };
  storage.set(l.LOUDNESS_KEY, JSON.stringify(seeded));
  assert.equal(l.loudnessCount(), l.MAX_CACHED);
  assert.equal(l.savedGain('k:0'), null);
});

test('unavailable storage never throws', () => {
  const { loudness: l, fail, storage } = load();
  fail();
  assert.doesNotThrow(() => l.rememberMeasurement('track', measurement()));
  assert.equal(l.savedMeasurement('track'), null);
  storage.getItem = () => { throw new Error('Read denied'); };
  assert.deepEqual(plain(l.readLoudness()), {});
  storage.delete = () => { throw new Error('Delete denied'); };
  assert.doesNotThrow(() => l.forgetLoudness());
});

test('the human-readable gain keeps a sign and a decimal comma', () => {
  const { loudness } = load();
  assert.equal(loudness.formatGain(0), '0 дБ');
  assert.equal(loudness.formatGain(3.2), '+3,2 дБ');
  assert.equal(loudness.formatGain(-4.08), '−4,1 дБ');
  assert.equal(loudness.formatGain(NaN), '0 дБ');
});

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const source = readFileSync(path.join(__dirname, 'loudness-meter.js'), 'utf8');
const { code } = transformSync(source, { format: 'cjs' });
function load(extra = {}) {
  const module = { exports: {} };
  // Deliberately no window, document, AudioContext, or worklet globals.
  vm.runInNewContext(code, { module, exports: module.exports, Math, Number, ...extra });
  return module.exports.createLoudnessMeter;
}
const createLoudnessMeter = load();

function near(actual, expected, tolerance = 0.01) {
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `${actual} should be within ${tolerance} of ${expected}`);
}
function tone(rate, seconds, amplitude = 0.1, frequency = 1000) {
  return Float32Array.from({ length: Math.round(rate * seconds) },
    (_, i) => amplitude * Math.sin(2 * Math.PI * frequency * i / rate));
}
function feed(meter, channels, sizes = [128]) {
  let offset = 0;
  let chunk = 0;
  while (offset < channels[0].length) {
    const end = Math.min(channels[0].length, offset + sizes[chunk % sizes.length]);
    meter.push(channels.map((channel) => channel.subarray(offset, end)));
    offset = end;
    chunk += 1;
  }
}

// Independent direct-form-I reference using the published 48 kHz BS.1770
// coefficient tables, exact block storage, and exact two-pass energy gating.
function reference48(channels) {
  const shelf = [1.53512485958697, -2.69169618940638, 1.19839281085285,
    -1.69065929318241, 0.73248077421585];
  const hp = [1, -2, 1, -1.99004745483398, 0.99007225036621];
  function filter(input, c) {
    const output = new Float64Array(input.length);
    let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
    for (let i = 0; i < input.length; i += 1) {
      const x = input[i];
      const y = c[0] * x + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
      output[i] = y;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
    }
    return output;
  }
  const energy = new Float64Array(channels[0].length);
  for (const channel of channels) {
    const weighted = filter(filter(channel, shelf), hp);
    for (let i = 0; i < energy.length; i += 1) energy[i] += weighted[i] ** 2;
  }
  const absolute = 10 ** ((-70 + 0.691) / 10);
  const blocks = [];
  for (let start = 0; start + 19200 <= energy.length; start += 4800) {
    let sum = 0;
    for (let i = start; i < start + 19200; i += 1) sum += energy[i];
    if (sum / 19200 >= absolute) blocks.push(sum / 19200);
  }
  if (!blocks.length) return null;
  const relative = blocks.reduce((a, b) => a + b, 0) / blocks.length * 0.1;
  const gated = blocks.filter((value) => value >= Math.max(relative, absolute));
  return -0.691 + 10 * Math.log10(gated.reduce((a, b) => a + b, 0) / gated.length);
}

for (const rate of [44100, 48000, 96000]) {
  test(`${rate} Hz: analytic 1 kHz level, stereo power sum, and raw peak`, () => {
    const pcm = tone(rate, 2);
    const mono = createLoudnessMeter(rate);
    const stereo = createLoudnessMeter(rate);
    feed(mono, [pcm]);
    feed(stereo, [pcm, pcm]);
    // A -20 dBFS peak sine has -23.0103 dBFS power; K weighting
    // and the -0.691 offset nearly cancel at 1 kHz.
    near(mono.snapshot().lufs, -23.01, 0.06);
    near(stereo.snapshot().lufs - mono.snapshot().lufs, 10 * Math.log10(2), 1e-9);
    near(stereo.snapshot().peakDb, 20 * Math.log10(Math.max(...pcm.subarray(0, rate / 10))), 1e-8);
    assert.equal(mono.snapshot().seconds, 2);
    assert.equal(mono.snapshot().blocks, 17);
    const leftOnly = createLoudnessMeter(rate);
    feed(leftOnly, [pcm, new Float32Array(pcm.length)]);
    near(leftOnly.snapshot().lufs, mono.snapshot().lufs, 1e-12);
  });
}

for (const frequency of [40, 100, 1000, 10000]) {
  test(`48 kHz matches published filter coefficients at ${frequency} Hz`, () => {
    const pcm = tone(48000, 1, 0.2, frequency);
    const meter = createLoudnessMeter(48000);
    meter.push([pcm]);
    near(meter.snapshot().lufs, reference48([pcm]), 0.00001);
  });
}

test('absolute gate rejects silence and sub-threshold tones; 400 ms is required', () => {
  const meter = createLoudnessMeter(48000);
  assert.equal(meter.snapshot(), null);
  meter.push([new Float32Array(48000)]);
  assert.equal(meter.snapshot(), null);
  meter.push([tone(48000, 1, 0.00001)]);
  assert.equal(meter.snapshot(), null);
  meter.reset();
  const pcm = tone(48000, 0.4);
  meter.push([pcm.subarray(0, pcm.length - 1)]);
  assert.equal(meter.snapshot(), null);
  meter.push([pcm.subarray(pcm.length - 1)]);
  assert.equal(meter.snapshot().blocks, 1);
});

test('relative gate excludes quiet sections and absolute gate excludes long silence', () => {
  const pcm = new Float32Array(48000 * 12);
  pcm.set(tone(48000, 3, 0.1));
  pcm.set(tone(48000, 3, 0.001), 48000 * 3);
  const meter = createLoudnessMeter(48000);
  feed(meter, [pcm], [1, 128, 4096, 731]);
  const result = meter.snapshot();
  near(result.lufs, reference48([pcm]), 0.01);
  near(result.lufs, -23.01, 0.3);
  assert.equal(result.seconds, 12);
  assert.equal(result.blocks, 117);
  const before = result.lufs;
  meter.push([new Float32Array(48000 * 5)]);
  near(meter.snapshot().lufs, before, 1e-12);
});

test('whole buffers and irregular worklet frames produce identical summaries', () => {
  const rate = 44100;
  const left = tone(rate, 1.731, 0.3, 71);
  const right = tone(rate, 1.731, 0.12, 7319);
  const whole = createLoudnessMeter(rate);
  const split = createLoudnessMeter(rate);
  whole.push([left, right]);
  feed(split, [left, right], [1, 127, 128, 333, 4096]);
  assert.deepEqual(split.snapshot(), whole.snapshot());
  const snapshot = split.snapshot();
  split.push([new Float32Array(0)]);
  assert.deepEqual(split.snapshot(), snapshot);
  snapshot.lufs = 100;
  assert.notEqual(split.snapshot().lufs, 100);
});

test('raw peak is track-wide, includes gated material, and is not clamped to 0 dBFS', () => {
  const meter = createLoudnessMeter(48000);
  const pcm = tone(48000, 1);
  pcm[0] = -1.25;
  meter.push([pcm]);
  const peak = 20 * Math.log10(1.25);
  near(meter.snapshot().peakDb, peak, 1e-12);
  meter.push([tone(48000, 1, 0.01)]);
  near(meter.snapshot().peakDb, peak, 1e-12);
});

test('reset clears peaks, filter history, partial hops, histogram, and duration', () => {
  const meter = createLoudnessMeter(48000);
  meter.push([tone(48000, 0.731, 0.9, 40)]);
  meter.reset();
  assert.equal(meter.snapshot(), null);
  const pcm = tone(48000, 1, 0.02);
  meter.push([pcm]);
  const fresh = createLoudnessMeter(48000);
  fresh.push([pcm]);
  assert.deepEqual(meter.snapshot(), fresh.snapshot());
});

test('invalid input is rejected before mutation and non-finite PCM cannot poison filters', () => {
  for (const rate of [0, -1, NaN, Infinity, 7999]) {
    assert.throws(() => createLoudnessMeter(rate), /sampleRate/);
  }
  const meter = createLoudnessMeter(48000);
  for (const channels of [null, [], [[], [], []], [new Float32Array(2), new Float32Array(1)]]) {
    assert.throws(() => meter.push(channels), /channel/i);
  }
  const pcm = tone(48000, 1);
  pcm[123] = NaN; pcm[234] = Infinity; pcm[345] = -Infinity;
  meter.push([pcm]);
  assert.ok(Number.isFinite(meter.snapshot().lufs));
  assert.equal(meter.snapshot().seconds, 1);
});

test('fixed histogram allocation retains early track history without per-block growth', () => {
  const allocations = [];
  class TrackedFloat64Array extends Float64Array {
    constructor(length) { super(length); allocations.push(length); }
  }
  const create = load({ Float64Array: TrackedFloat64Array });
  const meter = create(8000);
  const initial = allocations.slice();
  assert.deepEqual(initial, [8, 4, 17001, 17001]);
  assert.ok(initial.reduce((a, b) => a + b, 0) * 8 < 280000);
  const loud = tone(8000, 1, 0.1);
  const quiet = tone(8000, 1, 0.001);
  for (let i = 0; i < 60; i += 1) meter.push([loud]);
  const loudness = meter.snapshot().lufs;
  for (let i = 0; i < 240; i += 1) meter.push([quiet]);
  near(meter.snapshot().lufs, loudness, 0.02);
  assert.equal(meter.snapshot().blocks, 2997);
  assert.equal(meter.snapshot().seconds, 300);
  assert.deepEqual(allocations, initial);
  meter.reset();
  assert.deepEqual(allocations, initial);
});

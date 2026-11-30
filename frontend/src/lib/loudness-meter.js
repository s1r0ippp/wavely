// BS.1770-style integrated loudness estimate, not a certified LUFS meter.
// No browser globals or dependencies: safe to import from an AudioWorklet.
const OFFSET = -0.691;
const ABSOLUTE_GATE = -70;
const BIN_WIDTH = 0.01;
const BIN_COUNT = 17001; // -70 through +100 LUFS; the last bin also holds overflow.
const ABSOLUTE_ENERGY = 10 ** ((ABSOLUTE_GATE - OFFSET) / 10);

function coefficients(sampleRate) {
  // ITU shelf / RLB parameterization (not a generic RBJ high shelf).
  const shelfK = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
  const shelfQ = 0.7071752369554196;
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  const shelfD = 1 + shelfK / shelfQ + shelfK * shelfK;
  const shelf = [
    (vh + vb * shelfK / shelfQ + shelfK * shelfK) / shelfD,
    2 * (shelfK * shelfK - vh) / shelfD,
    (vh - vb * shelfK / shelfQ + shelfK * shelfK) / shelfD,
    2 * (shelfK * shelfK - 1) / shelfD,
    (1 - shelfK / shelfQ + shelfK * shelfK) / shelfD,
  ];
  const hpK = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
  const hpQ = 0.5003270373238773;
  const hpD = 1 + hpK / hpQ + hpK * hpK;
  // The RLB digital numerator is [1, -2, 1], NOT [1, -2, 1] / hpD.
  // This reproduces the BS.1770 48 kHz coefficients, including their gain.
  const highPass = [
    1, -2, 1,
    2 * (hpK * hpK - 1) / hpD,
    (1 - hpK / hpQ + hpK * hpK) / hpD,
  ];
  return [shelf, highPass];
}

/**
 * Streaming planar mono/stereo float PCM meter (sampleRate >= 8000 Hz).
 * push([left, right?]) accepts equal-length sample arrays; non-finite samples
 * are treated as zero. Supply every frame, including silence; empty pushes
 * are no-ops. Channel powers are summed, never averaged. No PCM is retained.
 *
 * snapshot() returns null until a complete, above-gate block exists, otherwise
 * { lufs, peakDb, seconds, blocks }. seconds includes all pushed frames;
 * blocks counts ALL completed 400 ms windows, including rejected silence.
 * peakDb is the track maximum raw sample peak in dBFS, NOT a true-peak value.
 * Windows use four nearest-frame 100 ms hops. Partial windows aren't flushed.
 *
 * Full-track gating retains energy sums/counts in fixed 0.01 LU bins rather
 * than individual blocks. Relative-gate decisions use each bin's mean energy,
 * so blocks within 0.01 LU of that gate can be classified approximately.
 */
export function createLoudnessMeter(sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
    throw new RangeError('sampleRate must be finite and at least 8000 Hz');
  }
  const [shelf, highPass] = coefficients(sampleRate);
  const hopFrames = Math.round(sampleRate / 10);
  const state = new Float64Array(8); // two DF-II transposed biquads per channel
  const hops = new Float64Array(4);
  const counts = new Float64Array(BIN_COUNT);
  const energies = new Float64Array(BIN_COUNT);
  let frames = 0;
  let hopPosition = 0;
  let hopEnergy = 0;
  let hopCount = 0;
  let blocks = 0;
  let peak = 0;
  let absoluteCount = 0;
  let absoluteEnergy = 0;

  function reset() {
    state.fill(0);
    hops.fill(0);
    counts.fill(0);
    energies.fill(0);
    frames = hopPosition = hopEnergy = hopCount = blocks = peak = 0;
    absoluteCount = absoluteEnergy = 0;
  }

  function push(channels) {
    if (!channels || (channels.length !== 1 && channels.length !== 2)) {
      throw new TypeError('Expected one or two planar PCM channels');
    }
    const left = channels[0];
    const right = channels.length === 2 ? channels[1] : null;
    if (!left || !Number.isSafeInteger(left.length) || left.length < 0
      || (channels.length === 2 && (!right || right.length !== left.length))) {
      throw new TypeError('PCM channels must have equal sample counts');
    }
    for (let i = 0; i < left.length; i += 1) {
      let energy = 0;
      // Advance both channels even for mono so channel-layout changes cannot
      // leave stale filter state waiting to reappear on a later stereo push.
      for (let channel = 0; channel < 2; channel += 1) {
        const raw = channel === 0 ? left[i] : (right ? right[i] : 0);
        const x = Number.isFinite(raw) ? raw : 0;
        peak = Math.max(peak, Math.abs(x));
        const s = channel * 4;
        const y = shelf[0] * x + state[s];
        state[s] = shelf[1] * x - shelf[3] * y + state[s + 1];
        state[s + 1] = shelf[2] * x - shelf[4] * y;
        const z = highPass[0] * y + state[s + 2];
        state[s + 2] = highPass[1] * y - highPass[3] * z + state[s + 3];
        state[s + 3] = highPass[2] * y - highPass[4] * z;
        energy += z * z;
      }
      hopEnergy += energy;
      hopPosition += 1;
      if (hopPosition === hopFrames) {
        hops[hopCount % 4] = hopEnergy;
        hopCount += 1;
        hopPosition = 0;
        hopEnergy = 0;
        if (hopCount >= 4) {
          blocks += 1;
          // Re-sum four hops instead of subtracting a rolling total: silence
          // must not inherit cancellation residue after a loud section.
          const mean = (hops[0] + hops[1] + hops[2] + hops[3]) / (4 * hopFrames);
          if (mean >= ABSOLUTE_ENERGY) {
            const loudness = OFFSET + 10 * Math.log10(mean);
            const bin = Math.min(BIN_COUNT - 1,
              Math.max(0, Math.floor((loudness - ABSOLUTE_GATE) / BIN_WIDTH)));
            counts[bin] += 1;
            energies[bin] += mean;
            absoluteCount += 1;
            absoluteEnergy += mean;
          }
        }
      }
    }
    frames += left.length;
  }

  function snapshot() {
    if (!absoluteCount) return null;
    const gate = Math.max(ABSOLUTE_ENERGY, absoluteEnergy / absoluteCount * 0.1);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < BIN_COUNT; i += 1) {
      if (counts[i] && energies[i] / counts[i] >= gate) {
        sum += energies[i];
        count += counts[i];
      }
    }
    if (!count) return null;
    return {
      lufs: OFFSET + 10 * Math.log10(sum / count),
      peakDb: 20 * Math.log10(peak),
      seconds: frames / sampleRate,
      blocks,
    };
  }

  return { push, reset, snapshot };
}

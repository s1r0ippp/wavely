import { createLoudnessMeter } from './loudness-meter';

class LoudnessProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.meter = createLoudnessMeter(sampleRate);
    this.active = false;
    this.contiguous = true;
    this.reportFrames = 0;
    this.frames = 0;
    this.revision = 0;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'active') this.active = data.value;
      if (data.type === 'seek') {
        this.contiguous = false;
        this.revision = data.revision;
        this.reportFrames = 0;
        this.frames = 0;
        this.meter.reset();
      }
      if (data.type === 'snapshot') this.report(data.complete, data.persist, data.final);
    };
  }

  report(complete = false, persist = false, final = false) {
    const measurement = this.meter.snapshot();
    this.port.postMessage({
      seconds: this.frames / sampleRate, lufs: null, peakDb: null,
      ...measurement, complete: Boolean(measurement && complete && this.contiguous), persist,
      revision: this.revision, final,
    });
  }

  process(inputs) {
    const channels = inputs[0];
    if (this.active && channels?.length) {
      this.meter.push(channels.length > 2 ? channels.slice(0, 2) : channels);
      this.frames += channels[0].length;
      this.reportFrames += channels[0].length;
      if (this.reportFrames >= sampleRate * 2) {
        this.reportFrames = 0;
        this.report();
      }
    }
    // Output intentionally silent: this is a measurement branch, not an audio path.
    return true;
  }
}

registerProcessor('wavely-loudness', LoudnessProcessor);

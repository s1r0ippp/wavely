import { useEffect, useState } from 'react';
import { isPageHidden } from '../lib/page-activity';
import { effectiveEq, readFx, subscribeFx } from '../lib/audio-fx';

export const getFadeNode = () => null;
export const getTrimNode = () => null;
export const getTapNode = () => null;
export const getMeterNode = () => null;
const resume = () => Promise.resolve(false);

// Reads are synchronous like AnalyserNode; only the polling loop crosses IPC.
export function createSpectrumAnalyser(sampleRate = 44100) {
  const bins = new Uint8Array(1024);
  return {
    frequencyBinCount: 1024,
    fftSize: 2048,
    context: { sampleRate },
    getByteFrequencyData(target) {
      target.fill(0);
      target.set(bins.subarray(0, Math.min(target.length, bins.length)));
    },
    getFloatFrequencyData(target) {
      target.fill(-Infinity);
      for (let i = 0; i < Math.min(target.length, bins.length); i += 1) {
        target[i] = bins[i] ? -100 + bins[i] * 70 / 255 : -Infinity;
      }
    },
    clear() { bins.fill(0); },
    update(snapshot) {
      bins.fill(0);
      bins.set(snapshot.bins.slice(0, bins.length));
    },
  };
}

export default function useAudioAnalyser(audioRef, enabled, fxEnabled = false, generation = 0) {
  const [analyser, setAnalyser] = useState(null);

  useEffect(() => {
    if (!enabled) { setAnalyser(null); return undefined; }
    const media = audioRef.current;
    if (!media) return undefined;
    let facade = createSpectrumAnalyser();
    setAnalyser(facade);
    let disposed = false;
    let revision = 0;
    let timer;
    let inFlight = false;
    const running = () => !disposed && !isPageHidden() && !media.paused && !media.ended && Boolean(media.src) && !media.seeking;
    const schedule = () => {
      if (running() && !timer && !inFlight) timer = setTimeout(poll, 70);
    };
    const poll = async () => {
      timer = undefined;
      if (!running() || inFlight) return;
      const ticket = revision;
      const token = media.token;
      const source = media.src;
      inFlight = true;
      try {
        const snapshot = await window.__TAURI__.core.invoke('audio_spectrum');
        if (ticket !== revision || !running() || token !== media.token || source !== media.src || snapshot.token !== token) return;
        if (!Array.isArray(snapshot.bins) || snapshot.fftSize !== 2048 || !Number.isFinite(snapshot.sampleRate) || snapshot.sampleRate <= 0) return;
        // A new identity restarts consumers that cache the Nyquist frequency.
        if (facade.context.sampleRate !== snapshot.sampleRate) {
          facade.clear();
          facade = createSpectrumAnalyser(snapshot.sampleRate);
          setAnalyser(facade);
        }
        facade.update(snapshot);
      } catch {
        if (ticket === revision) facade.clear();
      } finally {
        inFlight = false;
        schedule();
      }
    };
    const sync = () => {
      revision += 1;
      clearTimeout(timer);
      timer = undefined;
      facade.clear();
      schedule();
    };
    const events = ['play', 'playing', 'pause', 'ended', 'emptied', 'loadstart', 'seeking', 'seeked', 'error'];
    events.forEach((event) => media.addEventListener(event, sync));
    document.addEventListener('visibilitychange', sync);
    schedule();
    return () => {
      disposed = true;
      revision += 1;
      clearTimeout(timer);
      facade.clear();
      events.forEach((event) => media.removeEventListener(event, sync));
      document.removeEventListener('visibilitychange', sync);
    };
  }, [audioRef, enabled, generation]);
  useEffect(() => {
    let previous;
    const send = (fx) => {
      const eq = effectiveEq(fx);
      const effects = { eqEnabled: eq.active, gains: eq.gains, nightMode: fx.nightMode, fade: fx.fade };
      const key = JSON.stringify(effects);
      if (key === previous) return;
      previous = key;
      window.api.nativeAudio.effects(effects).catch((error) => {
        window.dispatchEvent(new CustomEvent('wavely:backend-error', { detail: `Обработка звука: ${error}` }));
      });
    };
    send(readFx());
    return subscribeFx(send);
  }, []);
  return { analyser: enabled ? analyser : null, resume, error: null };
}

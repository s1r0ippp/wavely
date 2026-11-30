import { useEffect } from 'react';
import { getMeterNode, getTrimNode } from './useAudioAnalyser';
import { gainForLoudness, rememberMeasurement, savedMeasurement, LOUDNESS_EVENT, LOUDNESS_KEY } from '../lib/loudness';
import { beginLoudnessStatus } from '../lib/loudness-status';
export { readLoudnessStatus, subscribeLoudnessStatus } from '../lib/loudness-status';
import workletUrl from '../lib/loudness-worklet.js?worker&url';

const tracks = new WeakMap();
const modules = new WeakMap();
let writing = 0;
const TRACK_EVENT = 'wavely:loudness-track';

function applyGain(audio, db, smooth = true) {
  const node = getTrimNode(audio);
  if (!node) return false;
  const now = node.context.currentTime;
  node.gain.cancelScheduledValues(now);
  if (smooth) node.gain.setTargetAtTime(10 ** (db / 20), now, 1.5);
  else node.gain.setValueAtTime(10 ** (db / 20), now);
  return true;
}

// Called when the resolved stream is assigned, not when the UI selects a track:
// during crossfade the selected track and the still-playing element can differ.
export function prepareTrackLoudness(audio, key, enabled) {
  tracks.set(audio, { key, url: audio.src });
  const baseline = enabled ? savedMeasurement(key) : null;
  const applied = applyGain(audio, baseline?.gainDb ?? 0, false);
  beginLoudnessStatus(enabled && key ? {
    key, phase: baseline?.complete && applied ? 'applied' : 'measuring',
    seconds: baseline?.seconds ?? 0, lufs: baseline?.lufs ?? null,
    appliedDb: applied ? baseline?.gainDb ?? 0 : 0, desiredDb: baseline?.gainDb ?? null,
  } : null);
  audio.dispatchEvent(new Event(TRACK_EVENT));
}

function loadWorklet(context) {
  if (!modules.has(context)) {
    const promise = context.audioWorklet.addModule(workletUrl).catch((error) => {
      modules.delete(context);
      throw error;
    });
    modules.set(context, promise);
  }
  return modules.get(context);
}

export default function useLoudness(audioRef, key, enabled, generation = 0) {
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return undefined;
    let disposeSession = () => {};
    let disposed = false;


    const start = (persistPrevious = true) => {
      const dispose = disposeSession;
      disposeSession = () => {};
      dispose(persistPrevious);
      const track = tracks.get(audio);
      if (!key || track?.key !== key || track.url !== audio.src) return;
      let alive = true;
      let node = null;
      let source = null;
      let sink = null;
      let starting = false;
      let lastSaved = 0;
      let latest = null;
      let ended = false;
      let finalPending = false;
      let draining = false;
      let closed = false;
      let finalTimer;
      let endDuration;
      let normalRate = (audio.playbackRate ?? 1) === 1;
      let contiguous = audio.currentTime <= 0.1;
      let revision = 0;
      let waiting = false;
      let baseline = savedMeasurement(key);
      let appliedDb = enabled ? baseline?.gainDb ?? 0 : 0;
      let lastSeconds = 0;
      const status = beginLoudnessStatus(enabled ? {
        key, seconds: baseline?.seconds ?? 0, lufs: baseline?.lufs ?? null,
        appliedDb, desiredDb: baseline?.gainDb ?? null,
      } : null);
      const current = () => alive && !disposed && tracks.get(audio) === track && audio.src === track.url;
      const active = () => !audio.paused && !audio.seeking && !audio.ended && !waiting;
      const sendActive = () => node?.port.postMessage({ type: 'active', value: active() });
      const playing = () => { waiting = false; sendActive(); };
      const stalled = () => { waiting = true; sendActive(); };
      const pause = () => {
        sendActive();
        node?.port.postMessage({ type: 'snapshot', persist: true });
      };
      const seek = () => {
        contiguous = false;
        revision += 1;
        latest = null;
        lastSaved = lastSeconds = 0;
        status.update({ phase: 'measuring', seconds: 0, lufs: null, desiredDb: null });
        node?.port.postMessage({ type: 'seek', revision });
        sendActive();
      };
      const rateChanged = () => { normalRate &&= (audio.playbackRate ?? 1) === 1; };
      const finish = () => {
        if (ended) return;
        ended = true;
        rateChanged();
        endDuration = audio.duration;
        finalPending = Boolean(node);
        node?.port.postMessage({ type: 'active', value: false });
        node?.port.postMessage({ type: 'snapshot', complete: contiguous && normalRate, final: true });
      };
      const cancelFinal = () => {
        if (savedMeasurement(key) === null) closeBranch();
      };
      const cancelFinalStorage = (event) => {
        if (event.key === LOUDNESS_KEY || event.key === null) cancelFinal();
      };
      const closeBranch = () => {
        if (closed) return;
        closed = true;
        finalPending = false;
        clearTimeout(finalTimer);
        window.removeEventListener(LOUDNESS_EVENT, cancelFinal);
        window.removeEventListener('storage', cancelFinalStorage);
        if (node) {
          node.port.onmessage = null;
          node.onprocessorerror = null;
          try { source?.disconnect(node); } catch { /* Already detached. */ }
          node.disconnect();
          node.port.close();
        }
        sink?.disconnect();
      };
      const persist = () => {
        if (!latest || latest.seconds < 15) return;
        writing += 1;
        try { rememberMeasurement(key, latest); } finally { writing -= 1; }
      };
      const attach = async () => {
        if (!current() || starting) return;
        if (!enabled) {
          if (applyGain(audio, 0)) clearInterval(wait);
          return;
        }
        source = getMeterNode(audio);
        if (!source) return;
        applyGain(audio, appliedDb, false);
        clearInterval(wait);
        if (baseline?.complete) {
          status.update({ phase: 'applied' });
          return;
        }
        starting = true;
        try {
          await loadWorklet(source.context);
          if (!current()) return;
          // Loading the module may have missed the beginning of playback.
          contiguous &&= audio.currentTime <= 0.1;
          rateChanged();
          node = new AudioWorkletNode(source.context, 'wavely-loudness', {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
            channelCount: 2, channelCountMode: 'max', channelInterpretation: 'speakers',
          });
          // A silent destination branch keeps the worklet processing without
          // duplicating the music or depending on the browser's graph pruning.
          sink = source.context.createGain();
          sink.gain.value = 0;
          node.connect(sink);
          sink.connect(source.context.destination);
          node.onprocessorerror = () => {
            if (!current()) return;
            status.update({ phase: 'error', error: 'AudioWorklet processorerror: loudness measurement stopped' });
            closeBranch();
          };
          node.port.onmessage = ({ data }) => {
            if (closed || data.revision !== revision) return;
            if (data.final && finalPending) {
              finalPending = false;
              const covered = Number.isFinite(endDuration) && endDuration > 0
                && Math.abs(data.seconds - endDuration) <= 0.1;
              latest = data.seconds >= 15 ? {
                ...data, complete: Boolean(data.complete && contiguous && normalRate && covered),
              } : latest;
              // A final response belongs only to the captured key, never the
              // current media element's gain or its newly assigned source.
              if (draining) closeBranch();
              persist();
              return;
            }
            if (!current() || draining) return;
            const covered = Number.isFinite(endDuration) && endDuration > 0
              && Math.abs(data.seconds - endDuration) <= 0.1;
            latest = { ...data, complete: Boolean(data.complete && contiguous && normalRate && ended && covered) };
            if (!Number.isFinite(data.lufs) || data.seconds < 15) {
              status.update({ phase: 'measuring', seconds: data.seconds ?? 0, lufs: data.lufs ?? null, appliedDb, desiredDb: null });
              return;
            }
            const desired = gainForLoudness(data.lufs, data.peakDb);
            // A partial cached measurement is a starting estimate, not evidence
            // that this new run has observed more of the song.
            if (!baseline || data.seconds >= baseline.seconds || desired < appliedDb) {
              const dt = Math.max(0, data.seconds - lastSeconds);
              // Raising is deliberately slow; newly discovered peaks can reduce
              // gain immediately (with a short ramp) before further analysis.
              appliedDb = desired < appliedDb ? desired : Math.min(desired, appliedDb + dt * 0.25);
              applyGain(audio, appliedDb);
            }
            status.update({ phase: 'applied', seconds: data.seconds, lufs: data.lufs, appliedDb, desiredDb: desired });
            lastSeconds = data.seconds;
            if (data.persist || latest.complete || data.seconds - lastSaved >= 10) {
              persist();
              lastSaved = data.seconds;
            }
          };
          source.connect(node);
          if (revision) node.port.postMessage({ type: 'seek', revision });
          sendActive();
        } catch (error) {
          // Never replace proper measurements with sparse RMS snapshots.
          if (current()) {
            status.update({ phase: 'error', error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}` });
            console.warn('Не удалось запустить анализ громкости AudioWorklet:', error);
            closeBranch();
          }
        }
      };
      const events = { playing, pause, waiting: stalled, seeked: sendActive, ratechange: rateChanged };
      for (const [event, handler] of Object.entries(events)) audio.addEventListener(event, handler);
      audio.addEventListener('seeking', seek);
      // Capture runs before App's bubbling ended handler can switch tracks.
      audio.addEventListener('ended', finish, true);
      const wait = setInterval(attach, 100);
      void attach();
      disposeSession = (save = true) => {
        alive = false;
        status.clear();
        clearInterval(wait);
        for (const [event, handler] of Object.entries(events)) audio.removeEventListener(event, handler);
        audio.removeEventListener('seeking', seek);
        audio.removeEventListener('ended', finish, true);
        if (save && finalPending && !closed) {
          draining = true;
          // Stop feeding the old meter immediately, but retain its message port
          // briefly so an already requested final snapshot can be delivered.
          try { source?.disconnect(node); } catch { /* Already detached. */ }
          window.addEventListener(LOUDNESS_EVENT, cancelFinal);
          window.addEventListener('storage', cancelFinalStorage);
          finalTimer = setTimeout(closeBranch, 500);
          persist();
        } else {
          closeBranch();
          if (save) persist();
        }
      };
    };
    const reset = () => {
      // Own writes only publish cache updates; restart only after an actual reset.
      if (!writing && savedMeasurement(key) === null) start(false);
    };
    const storage = (event) => { if (event.key === LOUDNESS_KEY || event.key === null) reset(); };
    const trackChanged = () => start();
    audio.addEventListener(TRACK_EVENT, trackChanged);
    window.addEventListener(LOUDNESS_EVENT, reset);
    window.addEventListener('storage', storage);
    start();
    return () => {
      disposed = true;
      audio.removeEventListener(TRACK_EVENT, trackChanged);
      window.removeEventListener(LOUDNESS_EVENT, reset);
      window.removeEventListener('storage', storage);
      disposeSession();
    };
  }, [audioRef, key, enabled, generation]);
}

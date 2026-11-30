import { useEffect, useRef } from 'react';

const QUALIFIED_MS = 30000;

// isCurrentSource(audio) must verify the active load's track, element and URL.
// onQualified receives (trackKey, generation), once per source/load after 30s.
export default function useQualifiedListening(audioRef, trackKey, generation, onQualified, isCurrentSource) {
  const callbacks = useRef({ onQualified, isCurrentSource });
  callbacks.current = { onQualified, isCurrentSource };

  useEffect(() => {
    if (trackKey == null) return undefined;

    let audio = null;
    let src = '';
    let currentSrc = '';
    let previous = null;
    let listenedMs = 0;
    let qualified = false;

    const reset = () => {
      previous = null;
      listenedMs = 0;
      qualified = false;
    };
    const canCount = () => audio && audio === audioRef.current
      && Boolean(audio.currentSrc || audio.src)
      && typeof callbacks.current.isCurrentSource === 'function'
      && callbacks.current.isCurrentSource(audio)
      && !audio.paused && !audio.seeking && !audio.ended && !audio.muted
      && audio.readyState >= 3;
    const baseline = () => {
      previous = canCount() ? {
        now: performance.now(),
        time: audio.currentTime,
        rate: audio.playbackRate,
      } : null;
    };
    const onSourceChange = () => {
      reset();
      src = audio.src;
      currentSrc = audio.currentSrc;
    };
    const events = ['play', 'playing', 'pause', 'seeking', 'seeked', 'ended',
      'waiting', 'stalled', 'volumechange', 'ratechange'];
    const detach = () => {
      if (!audio) return;
      events.forEach((event) => audio.removeEventListener(event, baseline));
      audio.removeEventListener('loadstart', onSourceChange);
      audio.removeEventListener('emptied', onSourceChange);
    };
    const tick = () => {
      const next = audioRef.current;
      if (next !== audio) {
        detach();
        audio = next;
        reset();
        src = audio?.src || '';
        currentSrc = audio?.currentSrc || '';
        if (audio) {
          events.forEach((event) => audio.addEventListener(event, baseline));
          audio.addEventListener('loadstart', onSourceChange);
          audio.addEventListener('emptied', onSourceChange);
        }
      } else if (audio && (audio.src !== src || audio.currentSrc !== currentSrc)) {
        onSourceChange();
      }

      const last = previous;
      baseline();
      if (!last || !previous || qualified) return;
      const elapsed = previous.now - last.now;
      const advanced = previous.time - last.time;
      // Media time proves playback occurred; only monotonic wall time is credited.
      // Large jumps (including seeks without events) are never listening time.
      if (elapsed <= 0 || advanced <= 0 || last.rate <= 0
        || previous.rate !== last.rate
        || advanced > (elapsed / 1000) * last.rate + 0.5) return;

      listenedMs += elapsed;
      if (listenedMs >= QUALIFIED_MS) {
        qualified = true;
        callbacks.current.onQualified?.(trackKey, generation);
      }
    };

    tick();
    const interval = setInterval(tick, 1000);
    return () => {
      clearInterval(interval);
      detach();
    };
  }, [audioRef, trackKey, generation]);
}

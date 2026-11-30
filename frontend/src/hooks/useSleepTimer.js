import { useCallback, useEffect, useRef, useState } from 'react';
import { getPlaybackVolume, setPlaybackVolume } from '../lib/playback-volume';

const FADE_MS = 8000;

// Таймер сна: через N минут или в конце текущего трека музыка плавно затихает и ставится на паузу.
export default function useSleepTimer({ audioRef, getVolume }) {
  const [timer, setTimer] = useState(null); // { mode: 'time', endsAt } | { mode: 'track' } | null
  const [remaining, setRemaining] = useState(0);
  const afterTrackRef = useRef(false);
  const fadeRef = useRef(0);

  const cancelFade = useCallback(() => {
    clearInterval(fadeRef.current);
    fadeRef.current = 0;
  }, []);

  const finish = useCallback((fade) => {
    const audio = audioRef.current;
    setTimer(null);
    afterTrackRef.current = false;
    if (!audio) return;
    const restore = () => { setPlaybackVolume(audio, getVolume()); };
    if (!fade || audio.paused) { audio.pause(); restore(); return; }
    cancelFade();
    const start = performance.now();
    const from = getPlaybackVolume(audio);
    fadeRef.current = setInterval(() => {
      const t = Math.min(1, (performance.now() - start) / FADE_MS);
      setPlaybackVolume(audio, Math.max(0, from * (1 - t)));
      if (t >= 1) { cancelFade(); audio.pause(); restore(); }
    }, 100);
  }, [audioRef, getVolume, cancelFade]);

  useEffect(() => {
    if (timer?.mode !== 'time') { setRemaining(0); return undefined; }
    const tick = () => {
      const left = timer.endsAt - Date.now();
      if (left <= 0) { finish(true); return; }
      setRemaining(left);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [timer, finish]);

  useEffect(() => () => cancelFade(), [cancelFade]);

  const startMinutes = useCallback((minutes) => {
    cancelFade();
    afterTrackRef.current = false;
    setTimer({ mode: 'time', endsAt: Date.now() + minutes * 60000 });
  }, [cancelFade]);
  const startAfterTrack = useCallback(() => {
    cancelFade();
    afterTrackRef.current = true;
    setTimer({ mode: 'track' });
  }, [cancelFade]);
  const cancel = useCallback(() => {
    cancelFade();
    afterTrackRef.current = false;
    setTimer(null);
    if (audioRef.current) setPlaybackVolume(audioRef.current, getVolume());
  }, [cancelFade, audioRef, getVolume]);

  // Зовётся из обработчика конца трека: true — музыку остановили, следующий трек не включаем.
  const consumeTrackEnd = useCallback(() => {
    if (!afterTrackRef.current) return false;
    finish(false);
    return true;
  }, [finish]);

  return { timer, remaining, startMinutes, startAfterTrack, cancel, consumeTrackEnd };
}

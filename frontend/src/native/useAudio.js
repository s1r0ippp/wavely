import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NativeMedia } from './media.js';

export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const formatRate = (rate) => `${Number.isInteger(rate) ? rate : rate.toFixed(2).replace(/0$/, '')}×`;
const VOLUME_KEY = 'wavely.volume.v1';
const RATE_KEY = 'wavely.rate.v1';
function readRate() {
  try {
    const value = Number(localStorage.getItem(RATE_KEY));
    return PLAYBACK_RATES.includes(value) ? value : 1;
  } catch { return 1; }
}
function readVolume() {
  try {
    const saved = localStorage.getItem(VOLUME_KEY);
    const value = saved === null ? NaN : Number(saved);
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : Math.cbrt(0.15);
  } catch { return Math.cbrt(0.15); }
}

export default function useAudio() {
  const [volume, setVolumeState] = useState(readVolume);
  const [muted, setMuted] = useState(false);
  const [rate, setRateState] = useState(readRate);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const audioRef = useRef(null);
  if (!audioRef.current) {
    audioRef.current = new NativeMedia(window.api.nativeAudio, volume ** 3);
    audioRef.current.playbackRate = rate;
  }
  const slots = useMemo(() => [audioRef], []);
  const spareRef = useRef(null);

  useEffect(() => {
    const media = audioRef.current;
    const sync = () => {
      setIsPlaying(!media.paused && !media.ended);
      setCurrentTime(media.currentTime);
      setDuration(Number.isFinite(media.duration) ? media.duration : 0);
    };
    const waiting = () => setIsLoading(true);
    const ready = () => setIsLoading(false);
    const events = ['timeupdate', 'durationchange', 'playing', 'play', 'pause', 'ended', 'emptied'];
    events.forEach((event) => media.addEventListener(event, sync));
    media.addEventListener('loadstart', waiting);
    ['canplay', 'error', 'emptied'].forEach((event) => media.addEventListener(event, ready));
    const timer = setInterval(() => { void media.poll(); }, 250);
    const retain = () => { void window.api.retainAudioCache?.(media.src ? [media.src] : []); };
    media.addEventListener('loadstart', retain);
    media.addEventListener('emptied', retain);
    const cacheTimer = setInterval(retain, 5000);
    return () => {
      clearInterval(timer);
      clearInterval(cacheTimer);
      events.forEach((event) => media.removeEventListener(event, sync));
      media.removeEventListener('loadstart', waiting);
      ['canplay', 'error', 'emptied'].forEach((event) => media.removeEventListener(event, ready));
      media.removeEventListener('loadstart', retain);
      media.removeEventListener('emptied', retain);
      media.stop();
      retain();
    };
  }, []);
  const toggle = useCallback(() => {
    const media = audioRef.current;
    if (!media.src) return;
    if (media.paused) void media.play().catch(() => {});
    else media.pause();
  }, []);
  const seek = useCallback((position) => { audioRef.current.currentTime = position; }, []);
  const stop = useCallback(() => { audioRef.current.stop(); setIsLoading(false); }, []);
  const setVolume = useCallback((value) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return;
    const next = Math.max(0, Math.min(1, parsed));
    audioRef.current.volume = next ** 3;
    setVolumeState(next);
    try { localStorage.setItem(VOLUME_KEY, String(next)); } catch { /* Storage is optional. */ }
  }, []);
  const toggleMute = useCallback(() => {
    const media = audioRef.current;
    media.muted = !media.muted;
    setMuted(media.muted);
  }, []);
  const setRate = useCallback((value) => {
    const next = Number(value);
    if (!PLAYBACK_RATES.includes(next)) return;
    audioRef.current.playbackRate = next;
    setRateState(next);
    try { localStorage.setItem(RATE_KEY, String(next)); } catch { /* Storage is optional. */ }
  }, []);
  const prepareTransition = useCallback((seconds) => audioRef.current.prepareTransition(seconds), []);
  const prepareSpare = useCallback(() => null, []);
  const commitCrossfade = useCallback(() => {}, []);
  return {
    backend: 'rust', audioRef, spareRef, slots, epoch: 0, activeSlot: 'a',
    prepareTransition, prepareSpare, commitCrossfade, isPlaying, isLoading, setIsLoading,
    currentTime, duration, buffered: [], volume, muted, rate,
    toggle, seek, setVolume, setRate, toggleMute, stop,
  };
}

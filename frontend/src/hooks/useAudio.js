import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getPlaybackVolume, setPlaybackMuted, setPlaybackVolume } from '../lib/playback-volume';

const VOLUME_KEY = 'wavely.volume.v1';
// Cubic slider response: this position produces exactly 0.15 playback gain.
const DEFAULT_VOLUME = Math.cbrt(0.15);
const RATE_KEY = 'wavely.rate.v1';
// Заданный список, а не свободный ввод: у каждой ступени осмысленное название в меню.
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
// Целые ступени без десятичной точки: «1×», но «0.75×».
export const formatRate = (rate) => `${Number.isInteger(rate) ? rate : rate.toFixed(2).replace(/0$/, '')}×`;
const FADE_TICK_MS = 50; // шаг затухания/нарастания: 20 обновлений в секунду не слышны как ступеньки

function readRate() {
  try {
    const value = Number(localStorage.getItem(RATE_KEY));
    return PLAYBACK_RATES.includes(value) ? value : 1;
  } catch {
    return 1;
  }
}

function readVolume() {
  try {
    const saved = localStorage.getItem(VOLUME_KEY);
    const value = saved === null ? NaN : Number(saved);
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : DEFAULT_VOLUME;
  } catch {
    return DEFAULT_VOLUME;
  }
}

/**
 * Воспроизведение на двух элементах <audio>.
 * Один элемент звучит, второй свободен: он нужен, чтобы начать следующий трек,
 * пока предыдущий ещё плавно затихает (кроссфейд). `audioRef` всегда указывает
 * на звучащий элемент, `spareRef` — на свободный; `epoch` меняется при их смене.
 */
export default function useAudio() {
  const slotA = useRef(null);
  const slotB = useRef(null);
  const slot = useRef('a'); // какой элемент сейчас звучит
  const [activeSlot, setActiveSlot] = useState('a');
  const pendingSpare = useRef(null);
  const fades = useRef(new Map()); // элемент → идентификатор идущего затухания/нарастания
  const [epoch, setEpoch] = useState(0);
  // refs заполняються после первого рендера, а elements — стабильный callback:
  // без этого сигнала эффекты ниже никогда бы не увидели элементы.
  const [mounted, setMounted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState([]);
  const [volume, setVolumeState] = useState(readVolume);
  const [muted, setMuted] = useState(false);
  const [rate, setRateState] = useState(readRate);

  // Стабильные объекты-указатели: .current вычисляется на момент чтения,
  // поэтому после смены слота все потребители видят новый элемент без переподписки.
  const audioRef = useMemo(() => ({
    get current() { return (slot.current === 'a' ? slotA : slotB).current; },
  }), []);
  const spareRef = useMemo(() => ({
    get current() { return (slot.current === 'a' ? slotB : slotA).current; },
  }), []);

  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const rateRef = useRef(rate);
  rateRef.current = rate;

  const elements = useCallback(() => [slotA.current, slotB.current].filter(Boolean), []);
  // Стабильный массив: по нему навешиваются слушатели, и новая ссылка на каждом
  // рендере заставляла бы переподписываться несколько раз в секунду.
  const slots = useMemo(() => [slotA, slotB], []);

  useEffect(() => { setMounted(true); }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.api?.retainAudioCache) return;
    const all = elements();
    const sync = () => window.api.retainAudioCache(all.map((element) => element.getAttribute('src')).filter(Boolean));
    for (const element of all) {
      element.addEventListener('loadstart', sync);
      element.addEventListener('emptied', sync);
    }
    // Also releases prepared requests discarded before an element received their URL.
    const timer = setInterval(sync, 5000);
    return () => {
      clearInterval(timer);
      for (const element of all) {
        element.removeEventListener('loadstart', sync);
        element.removeEventListener('emptied', sync);
      }
    };
  }, [elements, mounted]);

  const cancelFade = useCallback((element) => {
    const id = fades.current.get(element);
    if (id === undefined) return false;
    clearInterval(id);
    fades.current.delete(element);
    return true;
  }, []);

  // Каждый слот хранит свои параметры воспроизведения, даже до создания графа.
  const applyPlayback = useCallback((element) => {
    if (!element) return;
    setPlaybackVolume(element, volumeRef.current ** 3);
    setPlaybackMuted(element, mutedRef.current);
    element.defaultPlaybackRate = rateRef.current;
    element.playbackRate = rateRef.current;
    element.preservesPitch = true;
  }, []);

  useEffect(() => {
    elements().forEach((element) => {
      // Идущий фейд сам управляет громкостью: не сбиваем его.
      if (!fades.current.has(element) && pendingSpare.current !== element) setPlaybackVolume(element, volume ** 3);
      setPlaybackMuted(element, muted);
    });
  }, [volume, muted, elements, mounted]);

  useEffect(() => {
    elements().forEach((element) => {
      // defaultPlaybackRate переживает load(), playbackRate — нет: stop() очищает src.
      // Без первого смена трека возвращала бы скорость к 1×.
      element.defaultPlaybackRate = rate;
      element.playbackRate = rate;
      // Высота тона сохраняется: 1.25× звучит как ускоренная запись, а не как бурундук.
      element.preservesPitch = true;
    });
  }, [rate, elements, mounted]);

  useEffect(() => {
    const all = elements();
    if (!all.length) return undefined;
    // События приходят от обоих элементов: затухающий не должен портить состояние звучащего.
    const isActive = (event) => event.currentTarget === audioRef.current;
    const onTime = (event) => { if (isActive(event)) setCurrentTime(event.currentTarget.currentTime); };
    const onProgress = (event) => {
      if (!isActive(event)) return;
      const ranges = event.currentTarget.buffered;
      const next = Array.from({ length: ranges.length }, (_, i) => [ranges.start(i), ranges.end(i)]);
      setBuffered((previous) => previous.length === next.length && previous.every(([start, end], i) => start === next[i][0] && end === next[i][1])
        ? previous : next);
    };
    const onMeta = (event) => {
      if (!isActive(event)) return;
      setDuration(event.currentTarget.duration || 0);
      onProgress(event);
    };
    const onEmptied = (event) => { if (isActive(event)) setBuffered([]); };
    const onPlay = (event) => { if (isActive(event)) setIsPlaying(true); };
    const onPause = (event) => { if (isActive(event)) setIsPlaying(false); };
    const onWaiting = (event) => { if (isActive(event)) setIsLoading(true); };
    const onCanPlay = (event) => { if (isActive(event)) setIsLoading(false); };
    const onPlaying = (event) => { if (isActive(event)) setIsLoading(false); };

    all.forEach((element) => {
      element.addEventListener('timeupdate', onTime);
      element.addEventListener('loadedmetadata', onMeta);
      element.addEventListener('progress', onProgress);
      element.addEventListener('emptied', onEmptied);
      element.addEventListener('play', onPlay);
      element.addEventListener('pause', onPause);
      element.addEventListener('waiting', onWaiting);
      element.addEventListener('canplay', onCanPlay);
      element.addEventListener('playing', onPlaying);
    });
    return () => {
      all.forEach((element) => {
        element.removeEventListener('timeupdate', onTime);
        element.removeEventListener('loadedmetadata', onMeta);
        element.removeEventListener('progress', onProgress);
        element.removeEventListener('emptied', onEmptied);
        element.removeEventListener('play', onPlay);
        element.removeEventListener('pause', onPause);
        element.removeEventListener('waiting', onWaiting);
        element.removeEventListener('canplay', onCanPlay);
        element.removeEventListener('playing', onPlaying);
      });
    };
  }, [audioRef, elements, mounted]);

  const toggle = useCallback(() => {
    const a = audioRef.current;
    if (!a || !a.src) return;
    if (a.paused) {
      // A source change can reject a pending resume; never leak that rejection.
      a.play().catch((error) => {
        if (error?.name !== 'AbortError') console.error('[audio-play]', error);
      });
    } else a.pause();
  }, [audioRef]);

  const seek = useCallback((t) => {
    if (audioRef.current) audioRef.current.currentTime = t;
    setCurrentTime(t);
  }, [audioRef]);

  const setVolume = useCallback((v) => {
    const value = Number(v);
    if (!Number.isFinite(value)) return;
    const next = Math.max(0, Math.min(1, value));
    setVolumeState(next);
    try {
      localStorage.setItem(VOLUME_KEY, String(next));
    } catch (e) {
      console.error('[volume-save]', e);
    }
    if (next > 0) setMuted(false);
  }, []);

  const setRate = useCallback((value) => {
    const next = PLAYBACK_RATES.includes(Number(value)) ? Number(value) : 1;
    setRateState(next);
    try {
      localStorage.setItem(RATE_KEY, String(next));
    } catch (e) {
      console.error('[rate-save]', e);
    }
  }, []);

  const toggleMute = useCallback(() => {
    if (volume === 0) {
      setVolume(0.5);
      setMuted(false);
    } else setMuted((m) => !m);
  }, [volume, setVolume]);

  /**
   * Готовит свободный элемент к приёму следующего трека: гасит его прошлое,
   * очищает и ставит громкость в ноль. Звучащий элемент продолжает играть —
   * поэтому перекрытие начинается только после того, как новый трек загрузился.
   * Возвращает элемент или null, если перекрывать нечего.
   */
  const prepareSpare = useCallback(() => {
    const outgoing = audioRef.current;
    const incoming = spareRef.current;
    if (!incoming || !outgoing) return null;
    if (outgoing.paused || !outgoing.currentSrc) return null;
    // Свободный элемент может ещё затухать от прошлого перехода: два перекрытия
    // подряд не слышны, поэтому обрываем его и забираем под новый трек.
    cancelFade(incoming);
    incoming.pause();
    incoming.removeAttribute('src');
    incoming.load();
    applyPlayback(incoming);
    pendingSpare.current = incoming;
    setPlaybackVolume(incoming, 0); // новый трек стартует в тишине: иначе первый кадр щёлкнет
    return incoming;
  }, [audioRef, spareRef, cancelFade, applyPlayback]);

  /**
   * Меняет слоты и перекрёстно гасит: новый трек нарастает, старый уходит.
   * Вызывать только после того, как prepareSpare-элемент уже играет.
   * `fadeIn: false` — когда начало трека уже нарастает покадровым фейдом
   * (иначе два одинаковых пантографа сложились бы в провал громкости).
   */
  const commitCrossfade = useCallback((seconds, { fadeIn = true } = {}) => {
    const outgoing = audioRef.current;
    const incoming = spareRef.current;
    if (!outgoing || !incoming) return false;
    pendingSpare.current = null;
    const target = volumeRef.current ** 3;
    // A rapid transition can reuse an element with an unfinished ramp.
    // Cancel both before replacing timer IDs, otherwise old ramps become orphaned.
    cancelFade(outgoing);
    cancelFade(incoming);
    setPlaybackVolume(incoming, fadeIn ? 0 : target);
    slot.current = slot.current === 'a' ? 'b' : 'a';
    setActiveSlot(slot.current);
    setEpoch((value) => value + 1);
    // Событие play нового элемента пришло до смены слота и было проигнорировано:
    // иначе спиннер остался бы на экране навсегда.
    setIsPlaying(true);
    setIsLoading(false);
    setCurrentTime(0);
    // Метаданные нового элемента пришли ещё до свопа: событие уже не повторится,
    // поэтому длительность берём напрямую, иначе полоса перемотки осталась бы пустой.
    setDuration(Number.isFinite(incoming.duration) ? incoming.duration : 0);
    const ranges = incoming.buffered;
    setBuffered(Array.from({ length: ranges.length }, (_, i) => [ranges.start(i), ranges.end(i)]));

    const ramp = (element, from, to, done) => {
      const start = performance.now();
      fades.current.set(element, setInterval(() => {
        const t = Math.min(1, (performance.now() - start) / (seconds * 1000));
        setPlaybackVolume(element, from + (to - from) * t);
        if (t < 1) return;
        cancelFade(element);
        setPlaybackVolume(element, to);
        done?.();
      }, FADE_TICK_MS));
    };

    if (mutedRef.current || target <= 0 || !(seconds > 0)) {
      setPlaybackVolume(incoming, target);
      outgoing.pause();
      outgoing.removeAttribute('src');
      outgoing.load();
      setPlaybackVolume(outgoing, target);
      return true;
    }

    // Старый трек коротко доигрывает на полной громкости, если перекрытие длинное:
    // громкость уходит от текущей к нулю линейно, без ступеньки на первом тике.
    if (fadeIn) ramp(incoming, 0, target);
    ramp(outgoing, getPlaybackVolume(outgoing), 0, () => {
      outgoing.pause();
      outgoing.removeAttribute('src');
      outgoing.load();
      setPlaybackVolume(outgoing, target);
    });
    return true;
  }, [audioRef, spareRef, cancelFade]);

  // Немедленно останавливает звук: оба элемента глушатся, незавершённые фейды снимаются.
  const stop = useCallback(() => {
    pendingSpare.current = null;
    elements().forEach((element) => {
      cancelFade(element);
      element.pause();
      element.removeAttribute('src');
      element.load();
      setPlaybackVolume(element, volumeRef.current ** 3);
    });
    setCurrentTime(0);
    setDuration(0);
    setBuffered([]);
    setIsPlaying(false);
    setIsLoading(false);
  }, [elements, cancelFade]);

  useEffect(() => {
    // Capture nodes before React clears their refs during unmount.
    const all = [slotA.current, slotB.current].filter(Boolean);
    const activeFades = fades.current;
    return () => {
      pendingSpare.current = null;
      activeFades.forEach((id) => clearInterval(id));
      activeFades.clear();
      all.forEach((element) => {
        element.pause();
        element.removeAttribute('src');
        element.load();
      });
    };
  }, []);

  return {
    audioRef, spareRef, slots, epoch, activeSlot, prepareSpare, commitCrossfade,
    isPlaying, isLoading, setIsLoading,
    currentTime, duration, buffered, volume, muted, rate,
    toggle, seek, setVolume, setRate, toggleMute, stop,
  };
}

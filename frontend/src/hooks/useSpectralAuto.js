import { useEffect, useRef } from 'react';
import { EQ_FREQS, setAutoAdjust } from '../lib/audio-fx';

const SLOPE_DB_PER_OCTAVE = -4; // типичный наклон спектра музыки
const STRENGTH = 0.4;
const BAND_LIMIT = [2.5, 2.5, 4.5, 4.5, 4.5, 4.5, 4.5, 4.5, 4.5, 0]; // дБ; верхнюю полосу не трогаем

// Слушает баланс частот трека и плавно (до ±4,5 дБ) сглаживает перекосы: слишком гулкий бас или тусклые верха.
export default function useSpectralAuto(analyser, enabled, trackId, playing) {
  // Пауза не должна сбрасывать накопленные измерения, поэтому playing читаем из ref.
  const playingRef = useRef(playing);
  playingRef.current = playing;
  useEffect(() => {
    if (!enabled || !analyser) { setAutoAdjust(null); return undefined; }
    const bins = new Float32Array(analyser.frequencyBinCount);
    const nyquist = analyser.context.sampleRate / 2;
    const average = new Array(EQ_FREQS.length).fill(0);
    let samples = 0;

    const tick = () => {
      if (!playingRef.current) return;
      analyser.getFloatFrequencyData(bins);

      const raw = EQ_FREQS.map((freq, i) => {
        const from = Math.max(1, Math.floor((freq / Math.SQRT2 / nyquist) * bins.length));
        const to = Math.min(bins.length - 1, Math.ceil(((freq * Math.SQRT2) / nyquist) * bins.length));
        let sum = 0;
        let count = 0;
        for (let b = from; b <= to; b += 1) { if (Number.isFinite(bins[b])) { sum += bins[b]; count += 1; } }
        // Анализатор подключён до эквалайзера и компрессора.
        return count ? sum / count : null;
      });
      const mid = raw.slice(2, 9);
      if (mid.some((v) => v === null) || mid.reduce((a, v) => a + v, 0) / mid.length < -90) return; // тишина
      samples += 1;
      const alpha = samples === 1 ? 1 : 0.15;
      raw.forEach((value, i) => { if (value !== null) average[i] += (value - average[i]) * alpha; });
      if (samples < 4) return;

      const deviation = average.map((value, i) => value - SLOPE_DB_PER_OCTAVE * Math.log2(EQ_FREQS[i] / 1000));
      const reference = deviation.slice(2, 9).reduce((a, v) => a + v, 0) / 7;
      setAutoAdjust(deviation.map((value, i) => {
        const limit = BAND_LIMIT[i];
        return Math.round(Math.max(-limit, Math.min(limit, -(value - reference) * STRENGTH)) * 10) / 10;
      }));
    };

    setAutoAdjust(null);
    const id = setInterval(tick, 1000);
    return () => { clearInterval(id); setAutoAdjust(null); };
  }, [analyser, enabled, trackId]);
}

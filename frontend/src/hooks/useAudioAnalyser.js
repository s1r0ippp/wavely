import { useCallback, useEffect, useRef, useState } from 'react';
import { EQ_FREQS, effectiveEq, readFx, subscribeFx } from '../lib/audio-fx';
import { attachPlaybackOutput } from '../lib/playback-volume';

// Media elements can only be captured once, including across StrictMode remounts.
const sources = new WeakMap();

function report(record, error) {
  for (const listener of record.listeners) listener(error);
}

function resumeRecord(record) {
  try {
    return Promise.resolve(record.context.resume()).then(() => {
      report(record, null);
      return true;
    }, (error) => {
      report(record, error);
      return false;
    });
  } catch (error) {
    report(record, error);
    return Promise.resolve(false);
  }
}

function suspendIdle(record, audio) {
  // A captured element still needs its context to run on the direct output path.
  if (record.listeners.size || !audio.paused) return;
  try {
    Promise.resolve(record.context.suspend()).then(() => {
      // Playback or a new subscriber may have arrived while suspend was pending.
      if (record.listeners.size || !audio.paused) void resumeRecord(record);
    }).catch(() => {});
  } catch {
    // Suspending is only a power-saving optimization, never a playback failure.
  }
}

function applyFx(record, fx) {
  const now = record.context.currentTime;
  const eq = effectiveEq(fx);
  // Плавный переход (≈0,25 с), чтобы смена жанра между треками не щёлкала.
  record.filters.forEach((filter, i) => filter.gain.setTargetAtTime(eq.active ? eq.gains[i] : 0, now, 0.08));
  const { leveler, makeup } = record;
  if (fx.nightMode) {
    // Сжатие динамики — отдельный ночной режим, не обычная нормализация.
    leveler.threshold.setTargetAtTime(-24, now, 0.03);
    leveler.knee.setTargetAtTime(20, now, 0.03);
    leveler.ratio.setTargetAtTime(4, now, 0.03);
    leveler.attack.setTargetAtTime(0.01, now, 0.03);
    leveler.release.setTargetAtTime(0.25, now, 0.03);
    // No fixed makeup boost: quiet passages stay unchanged, loud peaks soften.
    makeup.gain.setTargetAtTime(1, now, 0.03);
  } else {
    leveler.threshold.setTargetAtTime(0, now, 0.03);
    leveler.knee.setTargetAtTime(0, now, 0.03);
    leveler.ratio.setTargetAtTime(1, now, 0.03);
    makeup.gain.setTargetAtTime(1, now, 0.03);
  }
}

function getSource(audio) {
  let record = sources.get(audio);
  if (record) return record;
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) throw new Error('Web Audio is not supported in this browser.');
  const context = new AudioContext();
  let source;
  try {
    source = context.createMediaElementSource(audio);
  } catch (error) {
    void context.close().catch(() => {});
    throw error;
  }
  // Цепочка обработки живёт всё время: источник → эквалайзер → выравнивание → выход.
  // При выключенных эффектах фильтры плоские, а компрессор не срабатывает.
  const filters = EQ_FREQS.map((frequency, i) => {
    const filter = context.createBiquadFilter();
    filter.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
    filter.frequency.value = frequency;
    filter.Q.value = 1.1;
    filter.gain.value = 0;
    return filter;
  });
  const leveler = context.createDynamicsCompressor();
  const makeup = context.createGain();
  const meter = context.createGain(); // точка замера: сырой сигнал трека, до эквалайзера и компрессора
  const trim = context.createGain(); // поправка громкости конкретного трека (lib/loudness)
  const fade = context.createGain(); // плавные переходы между треками (см. useTrackFade)
  const output = context.createGain(); // громкость и mute только после обработки и замеров
  // Страховка от клиппинга: выравнивание может поднять тихий трек до +9 дБ.
  const ceiling = context.createDynamicsCompressor();
  ceiling.threshold.value = -1.5;
  ceiling.knee.value = 0;
  ceiling.ratio.value = 20;
  ceiling.attack.value = 0.003;
  ceiling.release.value = 0.12;
  leveler.connect(makeup);
  makeup.connect(trim);
  trim.connect(ceiling);
  ceiling.connect(fade);
  fade.connect(output);
  attachPlaybackOutput(audio, output);
  source.connect(meter);
  const chain = [meter, ...filters, leveler];
  for (let i = 0; i < chain.length - 1; i += 1) chain[i].connect(chain[i + 1]);
  record = { context, source, filters, meter, leveler, makeup, trim, ceiling, fade, output, tap: makeup, analyser: null, listeners: new Set(), connected: false };
  sources.set(audio, record);
  applyFx(record, readFx());
  subscribeFx((fx) => applyFx(record, fx));
  // Never close this context: the element cannot be captured by another one.
  // These element-owned listeners also keep playback working after hook unmount.
  audio.addEventListener('play', () => { void resumeRecord(record); });
  audio.addEventListener('pause', () => suspendIdle(record, audio));
  audio.addEventListener('ended', () => suspendIdle(record, audio));
  output.connect(context.destination);
  record.connected = true;
  return record;
}

// Регулятор громкости для плавных переходов; null, пока аудиограф ещё не создан.
export function getFadeNode(audio) {
  return sources.get(audio)?.fade ?? null;
}

// Поправка громкости трека: стоит после компрессора, но до плавного перехода,
// чтобы фейды считались от уже выровненного сигнала.
export function getTrimNode(audio) {
  return sources.get(audio)?.trim ?? null;
}

// Узел-ответвление для измерения громкости; null, пока граф не создан.
export function getTapNode(audio) {
  return sources.get(audio)?.tap ?? null;
}

// Точка замера громкости трека: до компрессора, чтобы поправка не зависела от него.
export function getMeterNode(audio) {
  return sources.get(audio)?.meter ?? null;
}

export default function useAudioAnalyser(audioRef, enabled, fxEnabled = false, generation = 0) {
  const [analyser, setAnalyser] = useState(null);
  const [error, setError] = useState(null);
  const active = useRef(null);

  const resume = useCallback(() => {
    const record = active.current;
    return record ? resumeRecord(record) : Promise.resolve(false);
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    setAnalyser(null);
    setError(null);
    if (!audio) return undefined;
    // Set before any source is assigned; the local streaming proxy must allow CORS.
    audio.crossOrigin = 'anonymous';
    if (!enabled && !fxEnabled) return undefined;

    let record;
    let subscribed = false;
    const listener = (nextError) => setError(nextError);
    const release = () => {
      if (!record) return;
      if (subscribed) record.listeners.delete(listener);
      if (!record.listeners.size && record.analyser) {
        try { record.meter.disconnect(record.analyser); } catch { /* Already detached. */ }
        record.analyser.disconnect();
        record.analyser = null;
      }
      if (active.current === record) active.current = null;
      suspendIdle(record, audio);
    };

    try {
      record = getSource(audio);
      // Retry the direct route if an earlier graph setup failed.
      if (!record.connected) {
        record.output.connect(record.context.destination);
        record.connected = true;
      }
      if (enabled && !record.analyser) {
        const node = record.context.createAnalyser();
        // 48 кГц / 8192 ≈ 5,9 Гц: басовые полосы должны иметь разные бины.
        node.fftSize = 8192;
        node.smoothingTimeConstant = 0.8;
        // Подстройка измеряет исходный спектр, без обратной связи от EQ и компрессора.
        record.meter.connect(node);
        record.analyser = node;
      }
      record.listeners.add(listener);
      subscribed = true;
      active.current = record;
      setAnalyser(record.analyser || null);
      void resumeRecord(record);
    } catch (nextError) {
      setError(nextError);
      // Do not disconnect the direct output on analyser setup failure.
      if (record && !audio.paused) void resumeRecord(record);
      release();
    }
    return release;
    // generation: при кроссфейде звучащим становится другой элемент, и граф надо
    // построить уже для него — иначе новый трек играл бы в обход эквалайзера.
  }, [audioRef, enabled, fxEnabled, generation]);

  return { analyser: enabled ? analyser : null, resume, error };
}

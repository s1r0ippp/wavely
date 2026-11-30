// v2 captured listening-volume attenuation; only measurements from the raw
// source with downstream playback gain are reusable.
export const LOUDNESS_KEY = 'wavely.loudness.v3';
export const LOUDNESS_EVENT = 'wavely:loudness-change';
export const TARGET_LUFS = -18;
export const TARGET_RMS_DB = -18; // Legacy RMS target; not used by the v2 cache.
export const MAX_BOOST_DB = 9; // сильнее не поднимаем: начинает слышаться шум записи
export const MAX_CUT_DB = -12;
export const MAX_CACHED = 4000; // выше — выбрасываем самую старую запись

/** Peak headroom overrides the normal cut limit; unknown peaks never allow boost. */
export function gainForLoudness(lufs, peakDb) {
  if (!Number.isFinite(lufs)) return 0;
  const gain = Math.max(MAX_CUT_DB, Math.min(MAX_BOOST_DB, TARGET_LUFS - lufs));
  return Math.min(gain, Number.isFinite(peakDb) ? -2 - peakDb : 0);
}

/** Legacy RMS gain calculation, retained for older callers. */
export function gainForDb(measuredDb) {
  if (!Number.isFinite(measuredDb)) return 0;
  const gain = TARGET_RMS_DB - measuredDb;
  return Math.round(Math.max(MAX_CUT_DB, Math.min(MAX_BOOST_DB, gain)) * 10) / 10;
}

/** Legacy RMS-to-dBFS conversion; not an integrated LUFS measurement. */
export function dbFromSquares(sumSquares, count) {
  if (!(count > 0)) return NaN;
  const rms = Math.sqrt(Math.max(0, sumSquares) / count);
  return rms > 0 ? 20 * Math.log10(rms) : NaN;
}

/** Поправка для показа человеку: «+3,2 дБ», «−4,1 дБ», «0 дБ». */
export function formatGain(db) {
  if (!Number.isFinite(db) || Math.abs(db) < 0.05) return '0 дБ';
  return `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1).replace('.', ',')} дБ`;
}

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function notify() {
  try {
    window.dispatchEvent(new CustomEvent(LOUDNESS_EVENT));
  } catch {
    // Вне браузера событий нет: кэш остаётся просто объектом.
  }
}

function validMeasurement(value) {
  // Broad physical bounds reject corrupt data without excluding quiet material
  // or decoded floating-point peaks above full scale.
  return value && typeof value === 'object' && !Array.isArray(value)
    && Number.isFinite(value.lufs) && value.lufs >= -120 && value.lufs <= 12
    && (value.peakDb === null || (Number.isFinite(value.peakDb)
      && value.peakDb >= -120 && value.peakDb <= 24))
    && Number.isFinite(value.seconds) && value.seconds >= 0
    && value.seconds <= Number.MAX_SAFE_INTEGER
    && typeof value.complete === 'boolean';
}

function entryFor(value) {
  return {
    version: 2,
    lufs: value.lufs,
    peakDb: value.peakDb,
    seconds: value.seconds,
    complete: value.complete,
    gainDb: gainForLoudness(value.lufs, value.peakDb),
  };
}

export function readLoudness() {
  try {
    const stored = JSON.parse(storage()?.getItem(LOUDNESS_KEY));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored)
      .filter(([key, value]) => key && validMeasurement(value) && value.version === 2
        && Number.isFinite(value.gainDb)
        && value.gainDb === gainForLoudness(value.lufs, value.peakDb))
      .slice(-MAX_CACHED)
      .map(([key, value]) => [key, entryFor(value)]));
  } catch {
    return {};
  }
}

export function loudnessCount() {
  return Object.keys(readLoudness()).length;
}

export function savedMeasurement(key) {
  if (typeof key !== 'string' || !key) return null;
  const map = readLoudness();
  return Object.hasOwn(map, key) ? map[key] : null;
}

/** Compatibility accessor for consumers that only need the gain. */
export function savedGain(key) {
  return savedMeasurement(key)?.gainDb ?? null;
}

/** Callers control persistence cadence (about every ten seconds, plus completion). */
export function rememberMeasurement(key, measurement) {
  if (typeof key !== 'string' || !key || !validMeasurement(measurement)) return;
  const map = readLoudness();
  const previous = Object.hasOwn(map, key) ? map[key] : null;
  if (previous?.complete && !measurement.complete) return;
  const value = entryFor(measurement);
  if (previous && JSON.stringify(previous) === JSON.stringify(value)) return;
  const keys = Object.keys(map);
  if (!previous && keys.length >= MAX_CACHED) delete map[keys[0]];
  Object.defineProperty(map, key, { value, enumerable: true, configurable: true, writable: true });
  try {
    storage()?.setItem(LOUDNESS_KEY, JSON.stringify(map));
  } catch {
    // Кэш необязателен: трек просто измеряется заново при следующем запуске.
  }
  notify();
}

export function forgetLoudness() {
  try {
    storage()?.removeItem(LOUDNESS_KEY);
  } catch {
    // Нечего удалять — не ошибка.
  }
  notify();
}

export function subscribeLoudness(listener) {
  const handler = () => listener(loudnessCount());
  window.addEventListener(LOUDNESS_EVENT, handler);
  window.addEventListener('storage', handler);
  return () => {
    window.removeEventListener(LOUDNESS_EVENT, handler);
    window.removeEventListener('storage', handler);
  };
}

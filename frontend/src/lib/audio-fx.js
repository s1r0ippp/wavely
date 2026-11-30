// Настройки обработки звука: 10-полосный эквалайзер и выравнивание громкости.
export const FX_KEY = 'wavely.audio-fx.v1';
export const FX_EVENT = 'wavely:audio-fx-change';
export const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EQ_LIMIT = 12; // дБ
export const FADE_OPTIONS = [0, 2, 4, 6, 8, 12]; // секунды плавного перехода, 0 — выключено

export const EQ_PRESETS = {
  flat: { label: 'Плоский', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  bass: { label: 'Бас', gains: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0] },
  vocal: { label: 'Вокал', gains: [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1] },
  treble: { label: 'Высокие', gains: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6] },
  rock: { label: 'Рок', gains: [4, 3, 1, -1, -1, 1, 3, 4, 4, 3] },
  club: { label: 'Клуб', gains: [3, 2, 1, 2, 2, 2, 1, 0, 1, 2] },
};

export const DEFAULT_FX = Object.freeze({
  eqEnabled: false,
  preset: 'flat',
  gains: EQ_PRESETS.flat.gains,
  normalize: false,
  nightMode: false,
  dynamic: false,
  fade: 0,
  crossfade: 0,
});

export function normalizeFx(value) {
  const input = value && typeof value === 'object' ? value : {};
  const gains = Array.isArray(input.gains) && input.gains.length === EQ_FREQS.length
    ? input.gains.map((g) => (Number.isFinite(g) ? Math.max(-EQ_LIMIT, Math.min(EQ_LIMIT, g)) : 0))
    : DEFAULT_FX.gains.slice();
  return {
    eqEnabled: input.eqEnabled === true,
    preset: typeof input.preset === 'string' && (input.preset in EQ_PRESETS || input.preset === 'custom') ? input.preset : 'flat',
    gains,
    normalize: input.normalize === true,
    nightMode: input.nightMode === true,
    dynamic: input.dynamic === true,
    fade: FADE_OPTIONS.includes(input.fade) ? input.fade : 0,
    crossfade: FADE_OPTIONS.includes(input.crossfade) ? input.crossfade : 0,
  };
}

// Жанровая кривая динамического эквалайзера: не сохраняется, пересчитывается для каждого трека.
let auto = { genre: null, gains: null };
export function setAutoEq(genre, gains) {
  const same = auto.genre === genre && JSON.stringify(auto.gains) === JSON.stringify(gains ?? null);
  if (same) return;
  auto = { genre: genre ?? null, gains: gains ?? null };
  window.dispatchEvent(new CustomEvent(FX_EVENT));
}

// Подстройка по спектру: небольшие поправки, которые считаются, пока играет трек.
let adjust = null;
export function setAutoAdjust(gains) {
  if (JSON.stringify(adjust) === JSON.stringify(gains ?? null)) return;
  adjust = gains ?? null;
  window.dispatchEvent(new CustomEvent(FX_EVENT));
}

export function readFx() {
  let stored;
  try { stored = normalizeFx(JSON.parse(window.localStorage.getItem(FX_KEY))); } catch { stored = normalizeFx(null); }
  return { ...stored, autoGenre: auto.genre, autoGains: auto.gains, autoAdjust: adjust };
}

// Кривая, которая реально звучит: жанровая (если включён динамический режим и жанр найден) или своя.
export function effectiveEq(fx) {
  const hasGenre = Array.isArray(fx.autoGains);
  const hasAdjust = Array.isArray(fx.autoAdjust);
  const dynamicOn = fx.dynamic && (hasGenre || hasAdjust);
  if (!dynamicOn) return { gains: fx.gains, active: fx.eqEnabled, dynamicOn: false };
  const gains = EQ_FREQS.map((_, i) => {
    const value = (hasGenre ? fx.autoGains[i] : 0) + (hasAdjust ? fx.autoAdjust[i] : 0);
    return Math.round(Math.max(-EQ_LIMIT, Math.min(EQ_LIMIT, value)) * 10) / 10;
  });
  return { gains, active: true, dynamicOn: true };
}

export function saveFx(value) {
  const next = normalizeFx(value);
  try { window.localStorage.setItem(FX_KEY, JSON.stringify(next)); } catch { /* память недоступна: настройка живёт до перезапуска */ }
  window.dispatchEvent(new CustomEvent(FX_EVENT, { detail: next }));
  return next;
}

export function subscribeFx(listener) {
  const handler = () => listener(readFx());
  window.addEventListener(FX_EVENT, handler);
  window.addEventListener('storage', handler);
  return () => { window.removeEventListener(FX_EVENT, handler); window.removeEventListener('storage', handler); };
}

export const fxActive = (fx) => fx.eqEnabled || fx.normalize || fx.nightMode || fx.dynamic || fx.fade > 0;

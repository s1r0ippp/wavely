export const APPEARANCE_KEY = 'wavely.appearance';
export const APPEARANCE_EVENT = 'wavely:appearance-change';
const TAURI_APPEARANCE_KEY = 'wavely.appearance.scale-v2';
const isTauri = () => typeof window !== 'undefined' && (window.api?.runtime === 'tauri' || !!window.__TAURI__);
const appearanceKey = () => isTauri() ? TAURI_APPEARANCE_KEY : APPEARANCE_KEY;
export const THEMES = [
  { id: 'default', label: 'По умолчанию' },
  { id: 'amoled', label: 'AMOLED' },
  { id: 'gruvbox', label: 'Gruvbox' },
  { id: 'gruvbox-material', label: 'Gruvbox Material' },
  { id: 'everforest', label: 'Everforest' },
  { id: 'solarized', label: 'Solarized' },
  { id: 'nord', label: 'Nord' },
  { id: 'tokyo-night', label: 'Tokyo Night' },
];
export const SIDEBAR_ITEMS = [
  { id: 'home', label: 'Главная' },
  { id: 'search', label: 'Поиск' },
  { id: 'library', label: 'Библиотека' },
  { id: 'following', label: 'Мои исполнители' },
  { id: 'stats', label: 'Профиль и статистика' },
  { id: 'foryou', label: 'Моя волна' },
  { id: 'import', label: 'Импорт библиотеки' },
  { id: 'history', label: 'История' },
  { id: 'queue', label: 'Очередь' },
];
export const HOME_ITEMS = [
  { id: 'genres', label: 'Жанры' },
  { id: 'artists', label: 'По исполнителям' },
  { id: 'foryou', label: 'Моя волна' },
  { id: 'homeSections', label: 'Все подборки YouTube Music' },
  { id: 'visualizer', label: 'Визуализатор' },
];

export function normalizeAppearance(value) {
  const data = value && typeof value === 'object' ? value : {};
  const ids = SIDEBAR_ITEMS.map(({ id }) => id);
  const order = Array.isArray(data.sidebar?.order)
    ? [...new Set(data.sidebar.order.filter((id) => ids.includes(id)))] : [];
  return {
    theme: THEMES.some(({ id }) => id === data.theme) ? data.theme : 'default',
    interfaceScale: isTauri() && data.interfaceScaleVersion !== 2 ? 1
          : Number.isFinite(data.interfaceScale) ? Math.round(Math.max(0.8, Math.min(isTauri() ? 1 : 1.1, data.interfaceScale)) * 100) / 100 : 1,
        ...(isTauri() ? { interfaceScaleVersion: 2 } : {}),
    environment: ['stars', 'aurora'].includes(data.environment) ? 'bubbles'
      : ['off', 'snow', 'rain', 'bubbles', 'gold-dust', 'light-rain', 'fireflies', 'sakura', 'leaves', 'sparks'].includes(data.environment) ? data.environment : 'off',
    environmentIntensity: Number.isFinite(data.environmentIntensity) ? Math.max(0.25, Math.min(2, data.environmentIntensity)) : 1,
    sidebar: {
      order: [...order, ...ids.filter((id) => !order.includes(id))],
      hidden: ids.filter((id) => Array.isArray(data.sidebar?.hidden) && data.sidebar.hidden.includes(id)),
    },
    layout: Object.fromEntries(HOME_ITEMS.map(({ id }) => [id, typeof data.layout?.[id] === 'boolean' ? data.layout[id] : true])),
  };
}

let memory = normalizeAppearance();
let sessionOnly = false;

export function readAppearance() {
  if (typeof window === 'undefined' || sessionOnly) return normalizeAppearance(memory);
  try {
    const raw = window.localStorage.getItem(appearanceKey())
          ?? (isTauri() ? window.localStorage.getItem(APPEARANCE_KEY) : null);
    memory = normalizeAppearance(raw ? JSON.parse(raw) : undefined);
  } catch {
    // Keep settings usable when storage is blocked or contains invalid JSON.
  }
  return normalizeAppearance(memory);
}

let appliedScale;
function applyTheme(settings) {
  if (typeof document !== 'undefined') document.documentElement.dataset.theme = settings.theme;
  if (typeof window !== 'undefined' && window.api?.setInterfaceScale && appliedScale !== settings.interfaceScale) {
    window.api.setInterfaceScale(settings.interfaceScale);
    appliedScale = settings.interfaceScale;
  }
}

/** Apply and persist a complete settings object; unavailable storage is non-fatal. */
export function applyAppearance(value = readAppearance()) {
  memory = normalizeAppearance(value);
  applyTheme(memory);
  if (typeof window !== 'undefined') {
    try {
          window.localStorage.setItem(appearanceKey(), JSON.stringify(memory));
          sessionOnly = false;
        } catch {
          sessionOnly = true;
        }
    window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT, { detail: normalizeAppearance(memory) }));
  }
  return normalizeAppearance(memory);
}

/** Subscribe to local changes and other windows. Returns an unsubscribe function. */
export function subscribeAppearance(listener) {
  if (typeof window === 'undefined') return () => {};
  const notify = (event) => {
    if (event.type === 'storage' && event.key !== appearanceKey() && event.key !== null) return;
    const settings = event.type === APPEARANCE_EVENT ? normalizeAppearance(event.detail) : readAppearance();
    memory = settings;
    applyTheme(settings);
    listener(settings);
  };
  window.addEventListener(APPEARANCE_EVENT, notify);
  window.addEventListener('storage', notify);
  const settings = readAppearance();
  applyTheme(settings);
  listener(settings);
  return () => {
    window.removeEventListener(APPEARANCE_EVENT, notify);
    window.removeEventListener('storage', notify);
  };
}

// Sidebar imports this module on startup, even before the settings page is mounted.
applyTheme(readAppearance());

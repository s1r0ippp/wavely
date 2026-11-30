export const OSD_POSITION_KEY = 'wavely.osd-position.v1';
export const OSD_POSITIONS = {
  'top-left': 'Слева сверху', 'top-right': 'Справа сверху',
  'bottom-left': 'Слева снизу', 'bottom-right': 'Справа снизу', off: 'Отключены',
};
export function readOsdPosition() {
  try {
    const value = window.localStorage.getItem(OSD_POSITION_KEY);
    return Object.hasOwn(OSD_POSITIONS, value) ? value : 'bottom-right';
  } catch { return 'bottom-right'; }
}

export const HOTKEYS_KEY = 'wavely.hotkeys.v1';
export const DEFAULT_HOTKEYS = Object.freeze({
  volumeUp: 'Ctrl+Up', volumeDown: 'Ctrl+Down', next: 'Ctrl+Right',
  previous: 'Ctrl+Left', repeat: 'Ctrl+R', stop: 'Ctrl+Space',
  like: 'Ctrl+L', seekForward: 'Alt+Right', seekBack: 'Alt+Left',
});
export const HOTKEY_LABELS = {
  volumeUp: 'Громче', volumeDown: 'Тише', next: 'Следующий',
  previous: 'Предыдущий', repeat: 'Повтор', stop: 'Воспроизведение / пауза',
  like: 'Нравится', seekForward: 'Вперёд на 10 секунд', seekBack: 'Назад на 10 секунд',
};

const modifiers = ['Ctrl', 'Alt', 'Shift', 'Meta'];
const aliases = {
  control: 'Ctrl', ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Meta',
  arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  ' ': 'Space', space: 'Space', spacebar: 'Space', esc: 'Escape', escape: 'Escape',
  enter: 'Enter', tab: 'Tab', backspace: 'Backspace', delete: 'Delete',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', plus: 'Plus', '+': 'Plus',
};
const normalizeKey = (key) => aliases[key.toLowerCase()] || (/^[a-z0-9]$/i.test(key) ? key.toUpperCase() : /^f([1-9]|1[0-9]|2[0-4])$/i.test(key) ? key.toUpperCase() : '');

export function normalizeHotkey(value) {
  if (typeof value !== 'string') return '';
  const parts = value.split('+').map((part) => normalizeKey(part.trim()));
  if (parts.some((part) => !part) || new Set(parts).size !== parts.length) return '';
  const keys = parts.filter((part) => !modifiers.includes(part));
  if (keys.length !== 1) return '';
  return [...modifiers.filter((part) => parts.includes(part)), keys[0]].join('+');
}

/** Physical letter keys keep bindings stable across keyboard layouts. */
export function hotkeyFromEvent(event) {
  if (event.isComposing || ['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(event.key)) return '';
  const physical = /^(Key[A-Z]|Digit[0-9])$/.test(event.code || '') ? event.code.replace(/^(Key|Digit)/, '') : event.key;
  const key = normalizeKey(physical || '');
  if (!key || modifiers.includes(key)) return '';
  return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta', key].filter(Boolean).join('+');
}

export function validateHotkeys(value) {
  const seen = new Set();
  for (const id of Object.keys(DEFAULT_HOTKEYS)) {
    if (value?.[id] === '') continue;
    const binding = normalizeHotkey(value?.[id]);
    if (!binding) return `Запишите сочетание для «${HOTKEY_LABELS[id]}».`;
    if (seen.has(binding)) return `Сочетание ${binding} назначено несколько раз.`;
    seen.add(binding);
  }
  return '';
}

export function readHotkeys() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(HOTKEYS_KEY));
    const bindings = Object.fromEntries(Object.entries(DEFAULT_HOTKEYS).map(([id, fallback]) => [id, stored?.[id] === '' ? '' : normalizeHotkey(stored?.[id]) || fallback]));
    if (!validateHotkeys(bindings)) return bindings;
  } catch { /* Storage is optional; defaults also work outside the browser. */ }
  return { ...DEFAULT_HOTKEYS };
}

/** Throws on invalid bindings or failed persistence so callers can report failure. */
export function saveHotkeys(value) {
  const error = validateHotkeys(value);
  if (error) throw new Error(error);
  const bindings = Object.fromEntries(Object.keys(DEFAULT_HOTKEYS).map((id) => [id, normalizeHotkey(value[id])]));
  window.localStorage.setItem(HOTKEYS_KEY, JSON.stringify(bindings));
  return bindings;
}

/** Match exact modifiers; parent playback handlers should ignore editable targets. */
export function matchHotkey(event, binding) {
  const normalized = normalizeHotkey(binding);
  return Boolean(normalized) && !event.repeat && hotkeyFromEvent(event) === normalized;
}

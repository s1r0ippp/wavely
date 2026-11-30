import { useEffect, useId, useState } from 'react';
import { DEFAULT_HOTKEYS, HOTKEY_LABELS, OSD_POSITIONS, OSD_POSITION_KEY, readOsdPosition, hotkeyFromEvent, readHotkeys, saveHotkeys, validateHotkeys } from '../lib/hotkeys';

export default function HotkeySettings() {
  const id = useId();
  const [bindings, setBindings] = useState(readHotkeys);
  const [recording, setRecording] = useState(null);
  const [result, setResult] = useState(null);
  const error = validateHotkeys(bindings);
  const [position, setPosition] = useState(readOsdPosition);
  const [failed, setFailed] = useState([]);
  useEffect(() => {
    let active = true;
    const update = (event) => setFailed(event.detail?.failed || []);
    window.addEventListener('wavely:shortcut-status', update);
    window.api?.configureShortcuts?.(readHotkeys()).then((status) => { if (active) setFailed(status.failed || []); }).catch(() => { if (active) setFailed(Object.keys(DEFAULT_HOTKEYS)); });
    return () => {
      active = false;
      window.removeEventListener('wavely:shortcut-status', update);
      window.api?.suspendShortcuts?.(false);
    };
  }, []);
  const changePosition = (value) => {
    try {
      window.localStorage.setItem(OSD_POSITION_KEY, value);
      setPosition(value);
    } catch { setResult({ ok: false, text: 'Не удалось сохранить положение уведомлений.' }); }
  };

  const capture = (action, event) => {
    if (event.key === 'Tab') return;
    // Suppress browser shortcuts and playback while capturing, even for unsupported keys.
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.currentTarget.blur();
      return;
    }
    if (event.repeat) return;
    if (['Backspace', 'Delete'].includes(event.key) && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
      setBindings((current) => ({ ...current, [action]: '' }));
      setResult({ ok: true, text: 'Назначение снято. Сохраните изменения.' });
      event.currentTarget.blur();
      return;
    }
    const binding = hotkeyFromEvent(event);
    if (!binding) return;
    setBindings((current) => ({ ...current, [action]: binding }));
    setResult({ ok: true, text: 'Есть несохранённые изменения.' });
    event.currentTarget.blur();
  };

  const persist = (next, text) => {
    const validationError = validateHotkeys(next);
    if (validationError) {
      setResult({ ok: false, text: validationError });
      return;
    }
    try {
      const saved = saveHotkeys(next);
      setBindings(saved);
      setResult({ ok: true, text });
      window.dispatchEvent(new CustomEvent('wavely:hotkeys-change', { detail: saved }));
    } catch (failure) {
      setResult({ ok: false, text: failure?.message || 'Не удалось сохранить горячие клавиши.' });
    }
  };

  return (
    <section className="glass appearance-page space-y-4 rounded-2xl p-5" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="text-xl font-bold">Горячие клавиши</h2>
      <p id={`${id}-help`} className="text-sm leading-relaxed appearance-muted">
        Выберите поле и нажмите нужное сочетание клавиш. Tab — переход к следующему полю,
        Escape — отмена ввода, Backspace или Delete — снять назначение. Изменения применяются только после сохранения.
        Системные сочетания могут перехватываться операционной системой.
      </p>
      <div className="space-y-3">
        {Object.keys(DEFAULT_HOTKEYS).map((action) => (
          <div key={action} className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--appearance-inset)] p-3">
            <label htmlFor={`${id}-${action}`} className="min-w-32 flex-1 text-sm font-medium">
              {HOTKEY_LABELS[action]}
            </label>
            <input
              id={`${id}-${action}`}
              type="text"
              readOnly
              autoComplete="off"
              spellCheck={false}
              value={bindings[action]}
              placeholder="Не назначено"
              aria-describedby={`${id}-help${error ? ` ${id}-error` : ''}`}
              onFocus={() => { setRecording(action); window.api?.suspendShortcuts?.(true); }}
              onBlur={() => { setRecording(null); window.api?.suspendShortcuts?.(false); }}
              onKeyDown={(event) => capture(action, event)}
              className="w-full rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-input)] px-3 py-2.5 text-sm outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--appearance-accent)] sm:w-52"
            />
            <button type="button" className="appearance-button" disabled={!bindings[action]}
              aria-label={`Снять назначение: ${HOTKEY_LABELS[action]}`}
              onClick={() => {
                setBindings((current) => ({ ...current, [action]: '' }));
                setResult({ ok: true, text: 'Назначение снято. Сохраните изменения.' });
              }}>Снять</button>
          </div>
        ))}
      </div>
      <p role="status" className="text-sm appearance-muted">
        {recording ? `Нажмите сочетание для «${HOTKEY_LABELS[recording]}»…` : 'Сочетания работают глобально, в том числе в трее и поверх других приложений.'}
      </p>
      <p className="rounded-xl bg-[var(--appearance-inset)] p-3 text-sm appearance-muted">
        Во всём приложении также работает <kbd className="rounded border [border-color:var(--appearance-border)] px-1.5 py-0.5 text-xs">Ctrl+K</kbd>
        — палитра команд: поиск по трекам, исполнителям, плейлистам, настройкам и темам.
      </p>
      {failed.length > 0 && <p role="alert" className="text-sm appearance-error">Не удалось зарегистрировать глобально: {failed.map((action) => HOTKEY_LABELS[action]).join(', ')}. Сочетание может быть занято другой программой; в окне плеера оно продолжит работать.</p>}
      <div className="rounded-xl bg-[var(--appearance-inset)] p-3">
        <label htmlFor={`${id}-osd`} className="mb-2 block text-sm font-medium">Уведомления поверх окон</label>
        <select id={`${id}-osd`} className="appearance-input w-full rounded-xl px-3 py-2.5" value={position} onChange={(event) => changePosition(event.target.value)}>
          {Object.entries(OSD_POSITIONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <p className="appearance-muted mt-2 text-xs">Показываются при управлении хоткеями, когда плеер не в фокусе. {window.api?.runtime === 'tauri' ? 'Используется монитор основного окна плеера.' : 'Экран выбирается по положению указателя мыши.'}</p>
        {window.api?.previewOsd && <button type="button" className="appearance-button mt-3" disabled={position === 'off'} onClick={async () => {
          try {
            const response = await window.api.previewOsd(position);
            setResult({ ok: response.ok, text: response.ok ? 'Команда проверки отправлена. Подсказка должна появиться в выбранном углу.' : response.error || 'Ошибка запуска OSD' });
          } catch (error) { setResult({ ok: false, text: String(error?.message || error) }); }
        }}>Проверить OSD</button>}
      </div>
      {error && <p id={`${id}-error`} role="alert" className="text-sm appearance-error">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="appearance-button" disabled={!!error}
          onClick={() => persist(bindings, 'Горячие клавиши сохранены.')}>
          Сохранить
        </button>
        <button type="button" className="appearance-button"
          onClick={() => {
            setBindings(Object.fromEntries(Object.keys(DEFAULT_HOTKEYS).map((action) => [action, ''])));
            setResult({ ok: true, text: 'Все назначения сняты. Сохраните изменения.' });
          }}>Снять все</button>
        <button type="button" className="appearance-button"
          onClick={() => persist(DEFAULT_HOTKEYS, 'Горячие клавиши сброшены к стандартным.')}>
          Сбросить к стандартным
        </button>
      </div>
      {result && (!error || !result.ok) && (
        <p role={result.ok ? 'status' : 'alert'} className={`text-sm ${result.ok ? 'appearance-muted' : 'appearance-error'}`}>
          {result.text}
        </p>
      )}
    </section>
  );
}

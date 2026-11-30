import { useRef, useState } from 'react';
import { applyAppearance, readAppearance, THEMES } from '../lib/appearance';
import { HOTKEY_LABELS, hotkeyFromEvent, readHotkeys, saveHotkeys, validateHotkeys } from '../lib/hotkeys';
import ThemePreview from './ThemePreview';
export const WELCOME_KEY = 'wavely.welcome.v1';
export const GENRES_KEY = 'wavely.favorite-genres.v1';
const GENRE_TREE = {
  'Поп': ['Синти-поп', 'Дэнс-поп', 'Инди-поп', 'K-pop'], 'Рок': ['Альтернатива', 'Панк', 'Пост-рок', 'Гранж'],
  'Хип-хоп': ['Трэп', 'Бум-бэп', 'Грайм', 'Cloud rap'], 'Электроника': ['Хаус', 'Техно', 'Драм-н-бейс', 'Транс'],
  'Джаз': ['Свинг', 'Бибоп', 'Фьюжн', 'Smooth jazz'], 'Классика': ['Барокко', 'Романтизм', 'Неоклассика'],
  'Метал': ['Дэт-метал', 'Пауэр-метал', 'Нью-метал'], 'Инди': ['Шугейз', 'Дрим-поп', 'Пост-панк'],
  'R&B': ['Neo-soul', 'Contemporary R&B', 'Funk'], 'Lo-fi': ['Chillhop', 'Ambient', 'Study beats'],
  'Регги': ['Даб', 'Ска', 'Дэнсхолл'], 'Фолк': ['Инди-фолк', 'Кантри', 'Этника'], 'Саундтреки': ['Игровые', 'Кино', 'Аниме'],
};
const ALL_GENRES = [...Object.keys(GENRE_TREE), ...Object.values(GENRE_TREE).flat()];

export default function WelcomeScreen({ onComplete }) {
  const [step, setStep] = useState(0);
  const [hotkeys, setHotkeys] = useState(readHotkeys);
  const [genres, setGenres] = useState(() => {
    try { const value = JSON.parse(localStorage.getItem(GENRES_KEY)); return Array.isArray(value) ? [...new Set(value.filter((g) => ALL_GENRES.includes(g)))] : []; } catch { return []; }
  });
  const [theme, setTheme] = useState(() => readAppearance().theme);
  const [preview, setPreview] = useState(null);
  const previewTrigger = useRef(null);
  const [error, setError] = useState('');
  const hotkeyError = validateHotkeys(hotkeys);
  const toggleGenre = (genre) => setGenres((list) => list.includes(genre) ? list.filter((item) => item !== genre) : [...list, genre]);
  const finish = (skip = false) => {
    if (hotkeyError) { setStep(0); setError(hotkeyError); return; }
    const favorites = skip ? [] : genres;
    try {
      saveHotkeys(hotkeys);
      localStorage.setItem(GENRES_KEY, JSON.stringify(favorites));
      localStorage.setItem(WELCOME_KEY, 'done');
    } catch { setError('Не удалось сохранить настройки. Проверьте доступ к хранилищу приложения.'); return; }
    onComplete(favorites);
  };
  return (
    <div className="welcome-screen fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto p-6" role="dialog" aria-modal="true" aria-labelledby="welcome-title">
      <section className="glass theme-dialog my-auto w-full max-w-3xl rounded-3xl p-6 shadow-2xl sm:p-8" inert={preview ? '' : undefined}>
        <p className="appearance-muted mb-2 text-sm">Настроим Wavely под тебя · Шаг {step + 1} из 2</p>
        <h1 id="welcome-title" className="text-3xl font-bold">Добро пожаловать</h1>
        {step === 0 ? <div key="appearance" className="appearance-page">
          <h2 className="mb-3 mt-7 font-semibold">Тема и управление</h2>
          <div className="mb-5 grid grid-cols-1 gap-2 sm:grid-cols-2">{THEMES.map((item) => <div key={item.id} className="theme-choice" data-selected={theme === item.id}>
            <button type="button" aria-pressed={theme === item.id} className="theme-choice-select" onClick={() => { setTheme(item.id); applyAppearance({ ...readAppearance(), theme: item.id }); }}>{item.label}</button>
            <button type="button" className="theme-choice-preview" aria-label={`Предпросмотр: ${item.label}`} onClick={(event) => { previewTrigger.current = event.currentTarget; setPreview(item.id); }}>Предпросмотр</button>
          </div>)}</div>
          <h3 className="mb-2 font-semibold">Горячие клавиши</h3>
          <p id="hotkey-help" className="appearance-muted mb-3 text-sm">Нажмите поле и запишите сочетание клавиш. Tab — переход к следующему полю.</p>
          <div className="grid gap-2 sm:grid-cols-2">{Object.entries(hotkeys).map(([id, value]) => <label key={id} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--appearance-inset)] p-2 text-xs"><span>{HOTKEY_LABELS[id]}</span><input readOnly onFocus={() => window.api?.suspendShortcuts?.(true)} onBlur={() => window.api?.suspendShortcuts?.(false)} aria-describedby="hotkey-help hotkey-error" value={value} className="appearance-input w-36 rounded px-2 py-2 text-center" onKeyDownCapture={(event) => {
            if (event.key === 'Tab') return;
            event.preventDefault(); event.stopPropagation();
            if (event.repeat) return;
            const binding = hotkeyFromEvent(event);
            if (binding) { setHotkeys((current) => ({ ...current, [id]: binding })); setError(''); }
          }} /></label>)}</div>
          <p id="hotkey-error" className="appearance-error mt-3 text-sm" role="status">{hotkeyError}</p>
        </div> : <div key="genres" className="appearance-page">
          <h2 className="mb-3 mt-7 font-semibold">Любимые жанры</h2>
          <p className="appearance-muted mb-3 text-sm">Можно выбрать несколько или пропустить. Поджанры раскрываются под каждым выбранным жанром.</p>
          <div className="grid items-start gap-2 sm:grid-cols-2">{Object.entries(GENRE_TREE).map(([genre, children], index) => {
            const expanded = genres.includes(genre) || children.some((child) => genres.includes(child));
            return <div key={genre} className="genre-group rounded-xl bg-[var(--appearance-inset)] p-2">
              <button type="button" className="appearance-button w-full text-left" aria-pressed={genres.includes(genre)} aria-expanded={expanded} aria-controls={`genre-${index}`} onClick={() => toggleGenre(genre)}>{genre}</button>
              <div id={`genre-${index}`} className="genre-expansion" data-expanded={expanded} inert={!expanded ? '' : undefined} aria-hidden={!expanded}><div className="min-h-0 overflow-hidden"><div className="flex flex-wrap gap-2 pt-2">{children.map((child) => <button type="button" key={child} className="appearance-button text-xs" aria-pressed={genres.includes(child)} onClick={() => toggleGenre(child)}>{child}</button>)}</div></div></div>
            </div>;
          })}</div>
        </div>}
        {error && <p role="alert" className="appearance-error mt-4 text-sm">{error}</p>}
        <footer className="mt-7 flex flex-wrap items-center gap-3">
          {step === 1 && <button type="button" className="appearance-button" onClick={() => { setError(''); setStep(0); }}>Назад</button>}
          <div className="flex-1" />
          {step === 0 ? <button type="button" className="appearance-button appearance-primary" disabled={Boolean(hotkeyError)} onClick={() => { setError(''); setStep(1); }}>Далее</button> : <>
            <button type="button" className="appearance-button" onClick={() => finish(true)}>Пропустить</button>
            <button type="button" className="appearance-button appearance-primary" onClick={() => finish()}>Начать слушать</button>
          </>}
        </footer>
      </section>
      {preview && <ThemePreview theme={preview} onClose={() => { setPreview(null); requestAnimationFrame(() => previewTrigger.current?.focus()); }} />}
    </div>
  );
}

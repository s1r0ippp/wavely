import { useRef } from 'react';
import { THEMES } from '../lib/appearance';

export default function ThemePreview({ theme, onClose }) {
  const closeButton = useRef(null);
  const label = THEMES.find((item) => item.id === theme)?.label;
  return (
    <div data-theme={theme} className="theme-preview fixed inset-0 z-[90] flex items-center justify-center overflow-y-auto p-4" role="dialog" aria-modal="true" aria-labelledby="theme-preview-title"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDownCapture={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
        if (event.key === 'Tab') { event.preventDefault(); closeButton.current?.focus(); }
      }}>
      <section className="theme-surface theme-dialog w-full max-w-3xl rounded-3xl border p-5 shadow-2xl">
        <header className="mb-5 flex items-center justify-between gap-4">
          <div><h2 id="theme-preview-title" className="text-xl font-bold">{label}</h2><p className="appearance-muted text-sm">Предпросмотр — настройки не изменяются</p></div>
          <button ref={closeButton} autoFocus type="button" className="appearance-button" onClick={onClose}>Закрыть</button>
        </header>
        <div className="grid grid-cols-[minmax(80px,1fr)_3fr] gap-3" aria-hidden="true">
          <aside className="glass space-y-3 rounded-2xl p-3"><strong>Wavely</strong><p className="appearance-accent">Главная</p><p>Поиск</p><p>Библиотека</p></aside>
          <main className="glass rounded-2xl p-4"><h3 className="mb-3 text-2xl font-bold">Твоя музыка</h3><p className="appearance-muted mb-4">Подборки для любого настроения</p><div className="grid grid-cols-3 gap-3">{['Для тебя', 'Любимое', 'Открытия'].map((title) => <div key={title} className="rounded-xl bg-[var(--appearance-inset)] p-3"><div className="preview-cover mb-2 aspect-square rounded-lg" /><p className="text-sm">{title}</p></div>)}</div></main>
          <footer className="glass col-span-2 flex items-center justify-between gap-3 rounded-2xl p-4"><span>Любимый трек <span className="appearance-muted">· Исполнитель</span></span><span className="appearance-accent">◀　▶　▶▶</span><span className="preview-progress h-1 w-1/4 rounded-full" /></footer>
        </div>
      </section>
    </div>
  );
}

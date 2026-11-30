import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import IconButton from './IconButton';
import { IconMoon } from './Icons';

const MINUTES = [15, 30, 45, 60, 90];

function formatLeft(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

// Таймер сна в нижней панели: кнопка-луна и всплывающий список вариантов.
export default function SleepTimerButton({ sleep }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const menu = useRef(null);
  const [place, setPlace] = useState(null);
  const active = !!sleep.timer;

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (!root.current?.contains(event.target) && !menu.current?.contains(event.target)) setOpen(false);
    };
    const onResize = () => setOpen(false);
    const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const choose = (action) => { action(); setOpen(false); };
  const item = 'flex w-full items-center rounded-lg px-3 py-1.5 text-left text-sm text-white/75 transition-colors hover:bg-white/10 hover:text-white';
  const label = active
    ? (sleep.timer.mode === 'time' ? `Таймер сна: ${formatLeft(sleep.remaining)}` : 'Таймер сна: в конце трека')
    : 'Таймер сна';

  return (
    <div ref={root} className="relative flex shrink-0 items-center">
      <IconButton active={active || open} label={label} aria-haspopup="menu" aria-expanded={open}
        onClick={() => {
          if (!open && root.current) {
            // Нижняя панель обрезает всё, что выходит за её границы (contain: paint),
            // поэтому меню рисуем отдельным слоем поверх окна, над кнопкой.
            const rect = root.current.getBoundingClientRect();
            setPlace({ bottom: window.innerHeight - rect.top + 12, right: Math.max(8, window.innerWidth - rect.right - 8) });
          }
          setOpen((value) => !value);
        }}>
        <IconMoon className="h-5 w-5" />
      </IconButton>
      {active && sleep.timer.mode === 'time' && (
        <span className="pointer-events-none absolute -top-1 left-1/2 -translate-x-1/2 rounded-full bg-[var(--appearance-accent)] px-1.5 text-[10px] font-semibold leading-4 text-black tabular-nums">
          {formatLeft(sleep.remaining)}
        </span>
      )}
      {open && place && createPortal(
        <div ref={menu} role="menu" aria-label="Таймер сна"
          style={{ position: 'fixed', bottom: place.bottom, right: place.right, zIndex: 1000 }}
          className="liquid-glass-panel w-48 space-y-0.5 rounded-xl p-1.5 text-white">
          <p className="px-3 pb-1 pt-1 text-xs text-white/45">Остановить музыку</p>
          {MINUTES.map((m) => <button key={m} role="menuitem" type="button" className={item} onClick={() => choose(() => sleep.startMinutes(m))}>Через {m} мин</button>)}
          <button role="menuitem" type="button" className={item} onClick={() => choose(sleep.startAfterTrack)}>В конце трека</button>
          {active && <button role="menuitem" type="button" className={`${item} text-[var(--appearance-accent)]`} onClick={() => choose(sleep.cancel)}>Отключить таймер</button>}
        </div>,
        document.body,
      )}
    </div>
  );
}

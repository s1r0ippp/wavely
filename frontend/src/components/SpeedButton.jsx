import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import IconButton from './IconButton';
import { IconSpeed } from './Icons';
import { PLAYBACK_RATES, formatRate } from '../hooks/useAudio';

// Скорость воспроизведения в нижней панели: кнопка и всплывающий список ступеней.
export default function SpeedButton({ player }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const menu = useRef(null);
  const [place, setPlace] = useState(null);
  const rate = player.rate ?? 1;
  const active = rate !== 1;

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

  const item = 'flex w-full items-center justify-between rounded-lg px-3 py-1.5 text-left text-sm text-white/75 transition-colors hover:bg-white/10 hover:text-white';

  return (
    <div ref={root} className="relative flex shrink-0 items-center">
      <IconButton active={active || open} label={`Скорость воспроизведения: ${formatRate(rate)}`}
        aria-haspopup="menu" aria-expanded={open}
        onClick={() => {
          if (!open && root.current) {
            // Нижняя панель обрезает всё, что выходит за её границы (contain: paint),
            // поэтому меню рисуем отдельным слоем поверх окна, над кнопкой.
            const rect = root.current.getBoundingClientRect();
            setPlace({ bottom: window.innerHeight - rect.top + 12, right: Math.max(8, window.innerWidth - rect.right - 8) });
          }
          setOpen((value) => !value);
        }}>
        <IconSpeed className="h-5 w-5" />
      </IconButton>
      {active && (
        <span className="pointer-events-none absolute -top-1 left-1/2 -translate-x-1/2 rounded-full bg-[var(--appearance-accent)] px-1.5 text-[10px] font-semibold leading-4 text-black tabular-nums">
          {formatRate(rate)}
        </span>
      )}
      {open && place && createPortal(
        <div ref={menu} role="menu" aria-label="Скорость воспроизведения"
          style={{ position: 'fixed', bottom: place.bottom, right: place.right, zIndex: 1000 }}
          className="liquid-glass-panel w-44 space-y-0.5 rounded-xl p-1.5 text-white">
          <p className="px-3 pb-1 pt-1 text-xs text-white/45">Темп без изменения тона</p>
          {PLAYBACK_RATES.map((value) => (
            <button key={value} role="menuitemradio" aria-checked={value === rate} type="button" className={item}
              onClick={() => { player.setRate(value); setOpen(false); }}>
              {formatRate(value)}
              {value === rate && <span className="h-1.5 w-1.5 rounded-full bg-[var(--appearance-accent)]" />}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

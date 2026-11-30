import { IconClose, IconMaximize, IconMinimize } from './Icons';

export default function WindowControls() {
  const w = window.api?.window;
  const btn = 'flex h-8 w-9 items-center justify-center text-white/60 transition-colors hover:bg-white/10 hover:text-white';
  return (
    <div className="glass absolute right-3 top-2 z-[60] flex overflow-hidden rounded-xl [-webkit-app-region:no-drag]">
      <button className={btn} onClick={() => w?.minimize()} aria-label="Свернуть"><IconMinimize className="h-4 w-4" /></button>
      <button className={btn} onClick={() => w?.toggleMaximize()} aria-label="Развернуть"><IconMaximize className="h-4 w-4" /></button>
      <button className={`${btn} hover:!bg-red-500/80`} onClick={() => w?.close()} aria-label="Закрыть"><IconClose className="h-4 w-4" /></button>
    </div>
  );
}

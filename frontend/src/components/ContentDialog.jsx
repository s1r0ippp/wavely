import { useEffect, useRef } from 'react';
import { IconClose } from './Icons';

export default function ContentDialog({ title, onClose, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const previous = document.activeElement;
    const dialog = ref.current;
    dialog.showModal();
    return () => { dialog.close(); previous?.focus(); };
  }, []);
  return (
    <dialog ref={ref} onCancel={(e) => { e.preventDefault(); onClose(); }}
      aria-label={title}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      className="fixed inset-0 m-auto max-h-[80vh] w-[min(850px,90vw)] overflow-y-auto rounded-2xl border theme-surface p-5 text-white shadow-2xl">
      <header className="mb-5 flex items-center justify-between gap-4">
        <h2 className="text-xl font-bold">{title}</h2>
        <button type="button" aria-label="Закрыть" onClick={onClose} className="rounded-lg p-2 hover:bg-white/10"><IconClose className="h-5 w-5" /></button>
      </header>
      {children}
    </dialog>
  );
}

import { useEffect, useRef, useState } from 'react';

// window.prompt в Electron не работает, поэтому свой диалог ввода названия
export default function NameDialog({ title, initial = '', confirmLabel = 'Создать', onSubmit, onClose }) {
  const [value, setValue] = useState(initial);
  const ref = useRef(null);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const submit = () => value.trim() && onSubmit(value.trim());

  return (
    <div
      className="absolute inset-0 z-50 flex items-center justify-center bg-[var(--appearance-overlay)]"
      onMouseDown={onClose}
    >
      <div
        className="glass w-[380px] rounded-2xl bg-[var(--appearance-menu)] p-5 shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 className="mb-4 text-lg font-semibold">{title}</h2>
        <input
          ref={ref}
          value={value}
          maxLength={80}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
            if (e.key === 'Escape') onClose();
          }}
          placeholder="Название плейлиста"
          className="w-full rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-input)] px-4 py-2.5 text-sm outline-none placeholder:text-white/30 focus:border-white/30"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-xl px-4 py-2 text-sm text-white/70 transition hover:bg-white/10 hover:text-white"
          >
            Отмена
          </button>
          <button
            onClick={submit}
            disabled={!value.trim()}
            className="rounded-xl bg-white px-5 py-2 text-sm font-medium text-black transition hover:bg-white/90 disabled:opacity-40"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

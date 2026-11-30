import { useId } from 'react';

export default function BannedArtistsSettings({ artists = [], onUnban }) {
  const id = useId();

  return (
    <section aria-labelledby={`${id}-title`} className="glass min-w-0 space-y-4 rounded-2xl p-5 text-[var(--appearance-text)]">
      <header className="flex flex-wrap items-center gap-2">
        <h2 id={`${id}-title`} className="text-lg font-semibold">Заблокированные исполнители</h2>
        <span className="appearance-muted text-sm tabular-nums" aria-label={`Заблокировано исполнителей: ${artists.length}`}>
          {artists.length}
        </span>
      </header>
      <div className="appearance-muted space-y-1 text-sm leading-relaxed">
        <p>Все песни этих исполнителей скрыты в приложении, но не удалены. Список блокировок хранится локально на этом устройстве.</p>
        <p className="text-xs">Блокировка действует по точному имени из метаданных. Другие варианты имени и совместные записи могут не совпасть.</p>
      </div>
      {artists.length === 0 ? (
        <p className="appearance-muted rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-inset)] p-3 text-sm leading-relaxed">
          Пока нет заблокированных исполнителей. Чтобы скрыть все песни исполнителя, выберите «Заблокировать исполнителя» в меню трека.
        </p>
      ) : (
        <ul className="space-y-2">
          {artists.map(({ name }) => (
            <li key={name} className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-inset)] p-3">
              <span className="min-w-0 flex-1 basis-32 truncate text-sm font-medium" title={name}>{name}</span>
              <button
                type="button"
                className="appearance-button shrink-0"
                aria-label={`Разблокировать исполнителя: ${name}`}
                disabled={typeof onUnban !== 'function'}
                onClick={() => onUnban(name)}
              >
                Разблокировать
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

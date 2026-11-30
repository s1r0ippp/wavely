
// Group large jobs into a bounded number of bars; mixed groups stay still.
export function downloadSegments(items, maximum = 64) {
  if (!items.length) return [];
  const size = Math.max(1, Math.ceil(items.length / maximum));
  const segments = [];
  for (let i = 0; i < items.length; i += size) {
    const group = items.slice(i, i + size);
    segments.push({ ready: group.every((item) => item.status === 'ready'), failed: group.some((item) => item.status === 'failed') });
  }
  return segments;
}

export default function DownloadWave({ items, completed, total }) {
  const segments = downloadSegments(items);
  const ready = items.filter((item) => item.status === 'ready').length;
  return <div className="download-wave rounded-2xl border border-[var(--appearance-border)] bg-[var(--appearance-surface)] p-4">
    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
      <span className="text-sm font-medium">Твоя музыка становится ближе</span>
      <span className="text-xs tabular-nums appearance-muted">Готово {ready} из {total}</span>
    </div>
    <div role="progressbar" aria-label="Предзагрузка плейлиста" aria-valuemin={0} aria-valuemax={total || 1} aria-valuenow={Math.min(ready, total || 1)} aria-valuetext={`Обработано ${completed} из ${total}; успешно подготовлено ${ready}`}>
      <div className="download-wave-bars" aria-hidden="true">
        {(segments.length ? segments : [{ ready: false, failed: false }]).map((segment, i) => <span key={i}
          className={`download-wave-bar${segment.ready ? ' is-ready' : ''}`}
          style={{ '--wave-height': `${5 + Math.round((Math.sin(i * .63) ** 2) * 5)}px`, '--wave-delay': `${-i * .09}s` }} />)}
      </div>
    </div>
    <p className="mt-3 text-xs appearance-muted">Синие сегменты готовы и мягко пульсируют; серые ещё не скачаны. Большие списки сгруппированы. Ошибки указаны ниже.</p>
  </div>;
}

import { useEffect, useRef, useState } from 'react';
import ContentDialog from './ContentDialog';
import DownloadWave from './DownloadWave';

const LABELS = { pending: 'В очереди', downloading: 'Загрузка…', ready: 'Подготовлен', failed: 'Ошибка', cancelled: 'Отменён' };
export default function DownloadCenter({ onClose }) {
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('all');
  const alive = useRef(true);
  const refresh = async () => {
    const response = await window.api.preloadStatus();
    if (!alive.current) return;
    if (!response?.ok) throw new Error(response?.error || 'Не удалось прочитать состояние загрузок');
    setJob(response.job); setError('');
  };
  useEffect(() => {
    alive.current = true;
    let timer;
    const poll = async () => {
      try { await refresh(); } catch (failure) { if (alive.current) setError(String(failure.message || failure)); }
      if (alive.current) timer = setTimeout(poll, 1200);
    };
    poll();
    return () => { alive.current = false; clearTimeout(timer); };
  }, []);
  const action = async (send) => {
    if (busy) return;
    setBusy(true);
    try {
      const response = await send();
      if (!response?.ok) throw new Error(response?.error || 'Не удалось выполнить действие');
      await refresh();
    } catch (failure) { if (alive.current) setError(String(failure.message || failure)); }
    finally { if (alive.current) setBusy(false); }
  };
  const items = job?.items || [];
  const failed = items.filter((item) => item.status === 'failed');
  const visible = filter === 'failed' ? failed : items;
  return <ContentDialog title="Центр загрузок" onClose={onClose}>
    <p className="mb-4 text-sm appearance-muted">Предзагрузка плейлиста в аудиокэш. Потоковое прослушивание и автоматическая подготовка следующих песен здесь пока не отображаются. Кэш может удалять старые песни — это не постоянное офлайн-хранилище.</p>
    {error && <p role="alert" className="appearance-error mb-4 break-words">{error}</p>}
    {!job ? <p role="status" className="appearance-muted">Получаем сведения…</p> : <>
      <div className="glass mb-4 space-y-3 rounded-xl p-4">
        <p role="status">{job.running ? 'Подготовка плейлиста' : 'Последнее задание'} · {job.completed} / {job.total}</p>
        <DownloadWave items={items} completed={job.completed} total={job.total} />
        {job.current && <p className="truncate text-sm appearance-muted">Сейчас: {job.current.artist ? `${job.current.artist} — ` : ''}{job.current.title || job.current.key}</p>}
        {job.error && <p className="text-sm appearance-muted">{job.error}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="appearance-button" disabled={busy || !job.running} onClick={() => action(() => window.api.cancelPreload())}>Остановить после текущего трека</button>
          <button type="button" className="appearance-button" disabled={busy || job.running || !failed.length || !window.api.retryPreload} onClick={() => action(() => window.api.retryPreload())}>Повторить ошибки ({failed.length})</button>
        </div>
      </div>
      <div className="mb-3 flex gap-2" role="group" aria-label="Фильтр загрузок">{[['all', 'Все'], ['failed', 'С ошибками']].map(([value, title]) => <button key={value} type="button" className="appearance-button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{title}</button>)}</div>
      <ul className="space-y-2">{visible.map((item, index) => <li key={`${item.key}:${index}`} className="rounded-xl border border-[var(--appearance-border)] bg-[var(--appearance-panel)] p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2"><p className="min-w-0 break-words text-sm font-medium">{item.title || item.key}</p><span className={`text-xs ${item.status === 'failed' ? 'appearance-error' : 'appearance-muted'}`}>{LABELS[item.status] || item.status}</span></div>
        {item.artist && <p className="mt-1 text-xs appearance-muted">{item.artist}</p>}
        {item.error && <p className="mt-2 select-text break-words text-xs appearance-error">{item.error}</p>}
      </li>)}</ul>
      {!visible.length && <p className="py-6 text-center text-sm appearance-muted">{items.length ? 'Ошибок нет' : 'Заданий пока нет. Откройте плейлист и нажмите «Предзагрузить плейлист».'}</p>}
    </>}
  </ContentDialog>;
}

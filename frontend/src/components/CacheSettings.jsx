import { useEffect, useId, useRef, useState } from 'react';
import CacheUsageOrb from './CacheUsageOrb';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const units = ['Б', 'КиБ', 'МиБ', 'ГиБ'];
  const unit = bytes > 0 ? Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1) : 0;
  return `${(bytes / 1024 ** unit).toLocaleString('ru-RU', { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]}`;
}

export default function CacheSettings({ onOpenDownloads }) {
  const id = useId();
  const alive = useRef(false);
  const locked = useRef(false);
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState(null);

  const refresh = async () => {
    const response = await window.api.audioCacheInfo();
    if (!response?.ok) throw new Error(response?.error || 'Не удалось загрузить сведения о кэше.');
    if (alive.current) setInfo(response);
  };

  useEffect(() => {
    let active = true;
    alive.current = true;
    Promise.resolve().then(() => window.api.audioCacheInfo()).then((response) => {
      if (!active) return;
      if (!response?.ok) throw new Error(response?.error || 'Не удалось загрузить сведения о кэше.');
      setInfo(response);
    }).catch((error) => {
      if (active) setResult({ ok: false, text: error.message });
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; alive.current = false; };
  }, []);

  const run = async (clear = false) => {
    if (busy || locked.current) return;
    locked.current = true;
    setBusy(true);
    setResult(null);
    try {
      let response;
      if (clear) {
        response = await window.api.clearAudioCache();
        if (alive.current) setConfirming(false);
      }
      // Partial failures can still free space; always reload the actual usage.
      let refreshError;
      try { await refresh(); } catch (error) { refreshError = error; }
      if (clear && !response?.ok) throw new Error(response?.error || 'Не удалось очистить кэш. Остановите воспроизведение и повторите попытку.');
      if (refreshError) throw refreshError;
      if (clear && alive.current) setResult({ ok: true, text: window.api?.runtime === 'tauri'
        ? `Удалено файлов: ${response.removedFiles ?? 0} (${formatBytes(response.removedBytes ?? 0)}). Защищено в этой сессии: ${response.protectedFiles ?? 0}.`
        : 'Аудиокэш очищен.' });
    } catch (error) {
      if (alive.current) setResult({ ok: false, text: error?.message || 'Не удалось выполнить операцию с кэшем.' });
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const button = 'rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] px-4 py-2.5 text-sm font-medium hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-40';
  return (
    <section aria-labelledby={`${id}-title`} aria-busy={busy} className="glass space-y-4 rounded-2xl p-5 text-white">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={`${id}-title`} className="text-lg font-semibold">Аудиокэш</h2>
        {window.api?.runtime === 'tauri' && onOpenDownloads && <button type="button" className={button} onClick={onOpenDownloads}>Центр загрузок</button>}
      </div>
      <p className="text-sm leading-relaxed text-white/50">Сохранённое аудио ускоряет запуск треков. {window.api?.runtime === 'tauri' ? 'Лимит — 2 ГиБ. Старые неиспользуемые файлы удаляются автоматически; текущие аудиоэлементы и незавершённая подготовка защищены.' : 'При заполнении кэша старые файлы удаляются автоматически.'}</p>
      <dl className="grid grid-cols-3 gap-3 text-sm">
        <div><dt className="text-white/50">Занято</dt><dd className="mt-1 font-medium">{formatBytes(info?.bytes)}</dd></div>
        <div><dt className="text-white/50">Файлов</dt><dd className="mt-1 font-medium">{info?.files?.toLocaleString('ru-RU') ?? '—'}</dd></div>
        <div><dt className="text-white/50">Лимит аудио</dt><dd className="mt-1 font-medium">{formatBytes(info?.limitBytes)}</dd></div>
      </dl>
      <p className="text-xs text-white/45">{window.api?.runtime === 'tauri' ? 'Учтены только завершённые аудиофайлы; временные загрузки и метаданные не входят в эти значения.' : 'Размер и число файлов включают аудио, метаданные и незавершённые загрузки.'}</p>
      {window.api?.runtime === 'tauri' && info && <div className="flex flex-wrap items-center gap-5 rounded-2xl border border-[var(--appearance-border)] bg-[var(--appearance-panel)] p-4">
        <CacheUsageOrb bytes={info.bytes} limitBytes={info.limitBytes} />
        <div className="min-w-0 space-y-2 text-sm appearance-muted">
          <p className="font-medium text-[var(--appearance-text)]">Заполнение аудиокэша</p>
          <p>Можно освободить: {formatBytes(info.reclaimableBytes)}</p>
          <p>Используется плеером: {formatBytes(info.protectedBytes)} ({info.protectedFiles} файлов)</p>
        </div>
      </div>}
      {confirming ? (
        <div className="space-y-3 rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] p-3">
          <p id={`${id}-confirm`} className="text-sm">{window.api?.runtime === 'tauri' ? 'Удалить неиспользуемые завершённые файлы? Загрузки продолжатся; файлы текущих аудиоэлементов и активная подготовка останутся.' : 'Очистить аудиокэш? Фоновая загрузка будет отменена. Файлы, используемые для воспроизведения, останутся — их можно удалить после остановки трека.'} Библиотека и настройки сохранятся.</p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className={button} disabled={busy} aria-describedby={`${id}-confirm`} onClick={() => run(true)}>{busy ? 'Очистка…' : 'Да, очистить'}</button>
            <button type="button" className={button} disabled={busy} onClick={() => setConfirming(false)}>Отмена</button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-3">
          <button type="button" className={button} disabled={busy} onClick={() => { setConfirming(true); setResult(null); }}>Очистить кэш</button>
          <button type="button" className={button} disabled={busy} onClick={() => run()}>{busy ? 'Загрузка…' : 'Обновить сведения'}</button>
        </div>
      )}
      {result && <p role={result.ok ? 'status' : 'alert'} className={`break-words rounded-xl border px-3 py-2 text-sm ${result.ok ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200' : 'border-red-400/25 bg-red-500/10 text-red-200'}`}>{result.text}</p>}
    </section>
  );
}

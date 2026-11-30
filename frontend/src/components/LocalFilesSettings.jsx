import { useState } from 'react';

const button = 'rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] px-4 py-2.5 text-sm font-medium hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-40';

export default function LocalFilesSettings({ onAdd, onPlay }) {
  const api = window.api;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [lastTracks, setLastTracks] = useState([]);
  const [duplicates, setDuplicates] = useState(null);
  const analyzeDuplicates = async () => {
    setBusy(true); setMessage(null); setDuplicates(null);
    try {
      const response = await api.localDuplicates();
      if (!response?.ok) throw new Error(response?.error || 'Не удалось проверить файлы');
      setDuplicates(response);
      setMessage({ ok: true, text: `Проверено: ${response.scanned}; пропущено: ${response.skipped}. Групп совпадений: ${response.groups.length}. Ничего не удалено.` });
    } catch (error) { setMessage({ ok: false, text: String(error?.message || error) }); }
    finally { setBusy(false); }
  };

  if (!api?.pickLocalFiles) return <p className="text-sm appearance-muted">Свои файлы доступны только в приложении.</p>;

  const run = async (pick) => {
    setBusy(true);
    setMessage(null);
    try {
      const picked = await pick();
      if (!picked?.ok) { setMessage({ ok: false, text: 'Не удалось открыть выбор файлов.' }); return; }
      if (!picked.tracks.length) { setMessage({ ok: true, text: 'Ничего не выбрано или подходящих файлов нет (mp3, flac, wav, ogg, opus, m4a, aac).' }); return; }
      const result = await onAdd(picked.tracks);
      setLastTracks(picked.tracks);
      setMessage({ ok: true, text: result.added ? `Добавлено треков: ${result.added}. Они в плейлисте «Мои файлы».` : 'Эти файлы уже были в плейлисте «Мои файлы».' });
    } catch (e) {
      setMessage({ ok: false, text: e?.message || 'Не удалось добавить файлы.' });
    } finally { setBusy(false); }
  };

  const tone = message?.ok ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200' : 'border-rose-400/25 bg-rose-500/10 text-rose-200';
  return (
    <div className="space-y-4">
      <header>
        <h2 className="text-xl font-bold">Мои файлы</h2>
        <p className="mt-1 text-sm appearance-muted">Музыка с вашего компьютера играет как обычные треки: с очередью, эквалайзером и плавными переходами.</p>
      </header>
      <section className="glass space-y-3 rounded-2xl p-5 text-white">
        <p className="text-sm leading-relaxed text-white/50">{api.runtime === 'tauri' ? 'Название, исполнитель, альбом и длительность читаются из тегов; если тегов нет — из имени файла.' : 'Название и исполнитель берутся из имени файла (формат «Исполнитель - Название»).'} Файлы остаются на месте: плеер запоминает только путь, поэтому если файл переместить или удалить, трек перестанет играть.</p>
        <div className="flex flex-wrap gap-3">
          <button type="button" className={button} disabled={busy} onClick={() => run(api.pickLocalFiles)}>Добавить файлы…</button>
          <button type="button" className={button} disabled={busy || !api.pickLocalFolder} onClick={() => run(api.pickLocalFolder)}>Добавить папку…</button>
          {api.localDuplicates && <button type="button" className={button} disabled={busy} onClick={analyzeDuplicates}>Проверить дубликаты выбранных файлов</button>}
          {lastTracks.length > 0 && <button type="button" className={button} onClick={() => onPlay(lastTracks)}>Слушать добавленное</button>}
        </div>
        {duplicates?.groups.map((group) => <div key={group.hash} className="rounded-xl border border-white/10 p-3 text-sm">
          <p className="mb-2 font-medium">Совпадающее содержимое · {group.paths.length} файла</p>
          <ul className="select-text space-y-1 break-all text-xs appearance-muted">{group.paths.map((path) => <li key={path}>{path}</li>)}</ul>
        </div>)}
        {api.localDuplicates && <p className="text-xs appearance-muted">Проверка охватывает файлы, выбранные в этой сессии (до 5000, каждый до 512 МиБ). Это поиск побайтовых дубликатов, а не одинаковых записей в разных форматах. На большой коллекции может занять время.</p>}
        {message && <p role="status" className={`rounded-xl border px-3 py-2 text-sm ${tone}`}>{message.text}</p>}
      </section>
    </div>
  );
}

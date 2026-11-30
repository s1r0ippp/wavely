import { useEffect, useState } from 'react';
import ContentDialog from './ContentDialog';
import TrackList from './TrackList';

const neverBanned = () => false;

export default function TrackVersions({ track, onClose, onSelect, onReset, isArtistBanned = neverBanned }) {
  const [query, setQuery] = useState(`${track.artist || ''} ${track.title}`.trim());
  const [submitted, setSubmitted] = useState(query);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState({ loading: true, tracks: [], error: '' });
  useEffect(() => {
    let alive = true;
    setState({ loading: true, tracks: [], error: '' });
    window.api.findTrackVersions(track, submitted).then((res) => {
      if (alive) setState({ loading: false, tracks: res.tracks || [], error: res.ok ? '' : res.error || 'Не удалось найти версии' });
    }).catch((e) => { if (alive) setState({ loading: false, tracks: [], error: e.message }); });
    return () => { alive = false; };
  }, [track, submitted, revision]);
  const tracks = state.tracks.filter((candidate) => !isArtistBanned(candidate));
  return <ContentDialog title={`Выбрать версию · ${track.title}`} onClose={onClose}>
    <p className="appearance-muted mb-4 text-sm">Нажмите подходящую запись, чтобы сохранить соответствие YouTube. Название и положение трека в плейлисте не изменятся. Новая версия используется при следующем запуске трека.</p>
    <form className="mb-4 flex gap-2" onSubmit={(e) => { e.preventDefault(); setSubmitted(query.trim()); setRevision((v) => v + 1); }}>
      <input className="appearance-input min-w-0 flex-1 rounded-xl px-3 py-2" maxLength={300} value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Поиск другой версии" />
      <button className="appearance-button" disabled={state.loading || !query.trim()}>Найти</button>
    </form>
    {state.loading && <p className="appearance-muted">Ищем версии…</p>}
    {state.error && <p role="alert" className="appearance-error">{state.error}</p>}
    <TrackList isArtistBanned={isArtistBanned} items={tracks.map((track, i) => ({ track, i }))} currentKey={null} isPlaying={false}
      onPlay={(i) => onSelect(tracks[i])} onMore={() => {}} emptyText={state.loading ? '' : 'Версии не найдены'} />
    <button className="appearance-button mt-4" onClick={onReset}>Сбросить соответствие и подбирать автоматически</button>
  </ContentDialog>;
}

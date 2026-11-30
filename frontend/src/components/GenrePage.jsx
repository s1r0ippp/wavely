import { useEffect, useState } from 'react';
import TrackList from './TrackList';

export default function GenrePage({ genre, onBack, onPlayTracks, currentKey, isPlaying, likedKeys, onMore, isArtistBanned }) {
  const [result, setResult] = useState(null);
  const [revision, setRevision] = useState(0);
  const query = `${genre.query} music`;
  useEffect(() => {
    let active = true;
    setResult(null);
    Promise.resolve().then(() => window.api.searchMusic({ query })).then((response) => {
      if (!active) return;
      setResult(response?.ok ? { tracks: Array.isArray(response.tracks) ? response.tracks : [] } : { error: response?.error || 'Не удалось загрузить жанр' });
    }).catch((error) => { if (active) setResult({ error: String(error?.message || error) }); });
    return () => { active = false; };
  }, [query, revision]);
  const tracks = (result?.tracks || []).filter((track) => !isArtistBanned?.(track));
  return <section className="space-y-5 pb-8" aria-busy={!result}>
    <button type="button" className="appearance-button" onClick={onBack}>← К поиску</button>
    <h1 className="text-3xl font-bold">{genre.name}</h1>
    <p className="appearance-muted text-sm">Поиск музыки по жанру. Это результаты YouTube, не редакционная подборка.</p>
    {!result && <p role="status" className="appearance-muted animate-pulse motion-reduce:animate-none">Ищем треки… Можно вернуться к поиску, не дожидаясь ответа.</p>}
    {result?.error && <div role="alert" className="space-y-3"><p className="appearance-error">{result.error}</p><button type="button" className="appearance-button" onClick={() => setRevision((value) => value + 1)}>Повторить</button></div>}
    {result && !result.error && <TrackList items={tracks.map((track, i) => ({ track, i }))} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys} onPlay={(index) => onPlayTracks(tracks, index, genre.name)} onMore={onMore} isArtistBanned={isArtistBanned} emptyText="Треки этого жанра не найдены" />}
  </section>;
}

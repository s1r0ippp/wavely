import { useEffect, useState } from 'react';
import ContentDialog from './ContentDialog';
import Cover from './Cover';
import TrackList from './TrackList';
import ArtistCredits from './ArtistCredits';
import { ytIdOf } from '../lib/library';

const neverBanned = () => false;

export default function SimilarTracks({ track, onClose, onPlayTracks, onOpenArtist, currentKey, isPlaying, likedKeys, isArtistBanned = neverBanned }) {
  const [result, setResult] = useState({ status: 'loading', tracks: [] });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let alive = true;
    setResult({ status: 'loading', tracks: [] });
    async function load() {
      try {
        let seed = ytIdOf(track);
        if (!seed) {
          const found = await window.api.findTrackVersions(track, `${track.artist || ''} ${track.title}`.trim());
          if (!alive) return;
          seed = ytIdOf(found?.tracks?.[0] || {});
        }
        if (!seed) throw new Error('Не удалось найти этот трек для подбора похожей музыки.');
        const response = await window.api.recommend({ seeds: [seed], exclude: [seed] });
        if (!alive) return;
        if (!response?.ok) throw new Error(response?.error || 'Не удалось загрузить похожие песни.');
        const seen = new Set([seed]);
        const tracks = (response.tracks || []).filter((item) => {
          const key = ytIdOf(item);
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        setResult({ status: 'ready', tracks });
      } catch (error) {
        if (alive) setResult({ status: 'error', tracks: [], error: error.message || 'Не удалось загрузить похожие песни.' });
      }
    }
    load();
    return () => { alive = false; };
  }, [track, retry]);

  const tracks = result.tracks.filter((candidate) => !isArtistBanned(candidate));

  return (
    <ContentDialog title="Похожие песни" onClose={onClose}>
      <div className="mb-5 flex min-w-0 items-center gap-4">
        <Cover src={track.cover} className="h-16 w-16 shrink-0 rounded-xl" />
        <div className="min-w-0">
          <ArtistCredits track={track} onOpenArtist={onOpenArtist} className="block max-w-full truncate text-left text-lg font-semibold" />
          <p className="appearance-muted truncate text-sm">На основе «{track.title}»</p>
        </div>
      </div>
      {result.status === 'loading' ? <p role="status" className="appearance-muted py-5">Подбираем похожую музыку…</p>
        : result.status === 'error' ? <div role="alert" className="space-y-3"><p className="appearance-muted">{result.error}</p><button type="button" className="appearance-button" onClick={() => setRetry((value) => value + 1)}>Повторить</button></div>
          : <TrackList onOpenArtist={onOpenArtist} isArtistBanned={isArtistBanned} items={tracks.map((track, i) => ({ track, i }))} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}
            onPlay={(index) => onPlayTracks(tracks, index, `Похожие песни · ${track.artist || track.title}`)} onMore={() => {}}
            emptyText="Источник пока не предложил похожие песни" />}
    </ContentDialog>
  );
}

import { useEffect, useState } from 'react';
import { readAppearance, subscribeAppearance } from '../lib/appearance';
import MediaCard from './MediaCard';
import WaveVisualizer from './WaveVisualizer';
import Shelf, { ShelfSkeleton } from './Shelf';

const neverBanned = () => false;


/**
 * Главная: «Для вас» (по вашей истории) и подборки YouTube Music.
 * onPlayTracks(tracks, index, title) запускает очередь, onOpenCollection(card) открывает плейлист или альбом.
 */
export default function HomePage({ home, onPlayTracks, onOpenCollection, onPrefetch, onRetry, artists = [], favoriteGenres = [], analyser, isPlaying, onArtist, onGenre, onForYou, isArtistBanned = neverBanned }) {
  const [appearance, setAppearance] = useState(readAppearance);
  useEffect(() => subscribeAppearance(setAppearance), []);
  const { layout } = appearance;
    const visibleArtists = artists.filter((artist) => !isArtistBanned(artist.name));

  return (
    <div className="home-page flex flex-col gap-8 pb-4">

      {layout.artists && visibleArtists.length > 0 && (
        <Shelf title="По исполнителям" className="artists-grid home-shelf">
          {visibleArtists.slice(0, 12).map((artist) => (
            <MediaCard key={artist.name} title={artist.name} cover={artist.cover} onClick={() => onArtist(artist.name)} />
          ))}
        </Shelf>
      )}

      {layout.visualizer && <div className="home-wave-block" aria-hidden="true">
        <WaveVisualizer analyser={analyser} isPlaying={isPlaying} />
      </div>}

      {layout.foryou && <button type="button" onClick={onForYou} className="glass my-wave-card flex items-center justify-between rounded-2xl px-5 py-4 text-left hover:bg-white/10">
        <span className="text-xl font-bold">Моя волна</span><span className="text-sm text-white/60">Открыть подборку →</span>
      </button>}

      {layout.homeSections && <>
      {home.status === 'loading' && (
        <>
          <ShelfSkeleton />
          <ShelfSkeleton />
        </>
      )}

      {home.status === 'error' && (
        <div className="glass flex items-center justify-between gap-4 rounded-2xl px-5 py-4 text-sm">
          <span className="text-white/70">Не удалось загрузить подборки YouTube Music: {home.error}</span>
          <button
            onClick={onRetry}
            className="shrink-0 rounded-xl bg-white px-4 py-1.5 font-medium text-black transition hover:bg-white/90"
          >
            Повторить
          </button>
        </div>
      )}

      {home.sections.map((sec) => {
        const items = sec.items.filter((card) => card.kind === 'track'
                  ? !isArtistBanned(card.track)
                  : card.kind !== 'artist' || !isArtistBanned(card.name || card.title));
                const trackCards = items.filter((card) => card.kind === 'track');
                const tracks = trackCards.map((card) => card.track);
                if (!items.length) return null;
        return (
          <Shelf key={sec.id} title={sec.title} className="home-shelf">
            {items.map((card) => (
              <MediaCard
                key={`${card.kind}-${card.id}`}
                kind={card.kind}
                cover={card.cover}
                title={card.title}
                subtitle={card.subtitle}
                onHover={card.kind === 'track' ? () => onPrefetch(card.track) : undefined}
                onClick={() =>
                  card.kind === 'track'
                    ? onPlayTracks(tracks, trackCards.indexOf(card), sec.title)
                    : onOpenCollection(card)
                }
              />
            ))}
          </Shelf>
        );
      })}

      {home.status === 'ready' && !home.sections.length && (
        <p className="px-1 text-sm text-white/40">Подборок пока нет. Вставьте ссылку или запрос в поле выше.</p>
      )}
      </>}
    </div>
  );
}

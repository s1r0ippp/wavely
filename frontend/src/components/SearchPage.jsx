import { useEffect, useRef, useState } from 'react';
import { GENRES, POPULAR_GENRES, matchGenres } from '../lib/genres';
import Cover from './Cover';
import MediaCard from './MediaCard';
import TrackList from './TrackList';

const URL_PATTERN = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:www\.|(?:[\w-]+\.)+[a-z]{2,}(?:[/:?#]|\s|$)))/i;
const FILTERS = [['all', 'Все'], ['tracks', 'Треки'], ['artists', 'Исполнители'], ['collections', 'Альбомы'], ['genres', 'Жанры']];
const noop = () => {};
const neverBanned = () => false;

function ArtistCard({ artist, onOpen }) {
  return (
    <button type="button" onClick={() => onOpen?.(artist)} className="w-40 text-left" title={artist.name}>
      <Cover src={artist.cover} className="aspect-square w-full rounded-full" />
      <p className="mt-3 truncate font-medium">{artist.name}</p>
      <p className="appearance-muted text-sm">Исполнитель</p>
    </button>
  );
}

function GenreTile({ genre, onOpen }) {
  return (
    <button type="button" onClick={() => onOpen?.(genre)} className="appearance-button flex min-h-28 flex-col items-start justify-between gap-3 p-5 text-left">
      <span className="text-lg font-semibold">{genre.name}</span>
      <span className="appearance-muted text-xs">Жанр</span>
    </button>
  );
}

export default function SearchPage({ initialQuery = '', queryNonce, onPlayTracks, onOpenArtist, onOpenCollection, onOpenGenre, currentKey, isPlaying, likedKeys, onMore = noop, isArtistBanned = neverBanned }) {
  const [input, setInput] = useState(initialQuery);
  const [trigger, setTrigger] = useState({ revision: 0, immediate: true });
  const [filter, setFilter] = useState('all');
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const requestId = useRef(0);
  const query = input.trim();
  const validation = URL_PATTERN.test(query)
    ? 'Ссылки добавляются в Настройки → Импорт библиотеки. Здесь введите название песни, исполнителя или жанра.'
    : query.length > 500 ? 'Введите не более 500 символов.' : '';

  useEffect(() => {
    requestId.current += 1;
    setInput(initialQuery);
    setFilter('all');
    setTrigger((previous) => ({ revision: previous.revision + 1, immediate: true }));
  }, [initialQuery, queryNonce]);

  useEffect(() => {
    const id = ++requestId.current;
    let alive = true;
    setResult(null);
    setLoading(Boolean(query && !validation));
    if (!query || validation) return;
    const timer = setTimeout(async () => {
      try {
        const response = await window.api.searchCatalog(query);
        if (!alive || requestId.current !== id) return;
        setResult({
          query,
          tracks: Array.isArray(response?.tracks) ? response.tracks : [],
          artists: Array.isArray(response?.artists) ? response.artists : [],
          collections: Array.isArray(response?.collections) ? response.collections.filter((card) => card.kind === 'album' || card.kind === 'playlist') : [],
          warning: response?.warning,
          error: response?.ok ? '' : response?.error || 'Не удалось выполнить поиск. Попробуйте ещё раз.',
        });
      } catch (error) {
        if (alive && requestId.current === id) setResult({ query, tracks: [], artists: [], collections: [], error: error?.message || 'Не удалось выполнить поиск.' });
      } finally {
        if (alive && requestId.current === id) setLoading(false);
      }
    }, trigger.immediate ? 0 : 450);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, validation, trigger]);

  const genres = validation ? [] : matchGenres(query);
  const parents = GENRES.filter((parent) => genres.some((genre) => genre.id === parent.id || genre.parentId === parent.id));
  const data = result?.query === query ? result : null;
  const tracks = (data?.tracks || []).filter((track) => !isArtistBanned(track));
  const artists = (data?.artists || []).filter((artist) => !isArtistBanned(artist.name));
  const collections = (data?.collections || []).filter((card) => !isArtistBanned(card.artist?.name || card.artist || ''));
  const visibleTracks = filter === 'all' ? tracks.slice(0, 5) : tracks;
  const bestGenre = genres[0];
  const bestArtist = artists[0];
  const bestCollection = collections[0];
  const bestTracks = tracks.slice(0, 1);
  const renderTracks = (list) => (
    <TrackList isArtistBanned={isArtistBanned} items={list.map((track, i) => ({ track, i }))} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}
      onPlay={(index) => onPlayTracks?.(list, index, `Поиск: ${query}`)} onMore={onMore} emptyText="Треки не найдены" />
  );
  const show = (category) => filter === 'all' || filter === category;

  return (
    <div className="flex w-full min-w-0 flex-col gap-6 pb-8 text-(--appearance-text)">
      <h1 className="text-3xl font-bold">Поиск</h1>
      <form className="flex gap-3" onSubmit={(event) => {
        event.preventDefault();
        requestId.current += 1;
        setTrigger((previous) => ({ revision: previous.revision + 1, immediate: true }));
      }}>
        <input type="search" aria-label="Поиск музыки" aria-invalid={Boolean(validation)} aria-describedby={validation ? 'catalog-search-error' : undefined}
          value={input} onChange={(event) => {
            requestId.current += 1;
            setInput(event.target.value);
            setTrigger((previous) => ({ revision: previous.revision + 1, immediate: false }));
          }} placeholder="Треки, исполнители, альбомы или жанры" className="appearance-input min-w-0 flex-1 rounded-xl px-4 py-3" />
        <button type="submit" disabled={!query || Boolean(validation)} className="appearance-button appearance-primary">Найти</button>
      </form>
      {validation && <p id="catalog-search-error" role="alert" className="appearance-error text-sm">{validation}</p>}
      {!query ? (
        <>
          <section>
            <h2 className="mb-3 text-xl font-semibold">Популярные жанры</h2>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">{POPULAR_GENRES.map((genre) => <GenreTile key={genre.id} genre={genre} onOpen={onOpenGenre} />)}</div>
          </section>
          <section>
            <h2 className="mb-3 text-xl font-semibold">Все жанры</h2>
            <div className="flex flex-wrap gap-2">{GENRES.map((genre) => <button key={genre.id} type="button" className="appearance-button" onClick={() => onOpenGenre?.(genre)}>{genre.name}</button>)}</div>
          </section>
        </>
      ) : !validation && (
        <>
          <div className="flex flex-wrap gap-2" aria-label="Категории поиска">
            {FILTERS.map(([id, label]) => <button key={id} type="button" aria-pressed={filter === id} className="appearance-button" onClick={() => setFilter(id)}>{label}</button>)}
          </div>
          {loading && <p role="status" className="appearance-muted">Ищем…</p>}
          {data?.error && <div role="alert" className="appearance-error flex flex-wrap items-center gap-3"><p>{data.error}</p><button type="button" className="appearance-button" onClick={() => setTrigger((previous) => ({ revision: previous.revision + 1, immediate: true }))}>Повторить</button></div>}
          {data?.warning && <p role="status" className="appearance-muted text-sm">{data.warning}</p>}
          {filter === 'all' && (bestGenre || bestArtist || bestTracks.length > 0 || bestCollection) && (
            <section>
              <h2 className="mb-3 text-xl font-semibold">Лучший результат</h2>
              {bestGenre ? <GenreTile genre={bestGenre} onOpen={onOpenGenre} />
                : bestArtist ? <ArtistCard artist={bestArtist} onOpen={onOpenArtist} />
                  : bestTracks.length ? renderTracks(bestTracks)
                    : <MediaCard {...bestCollection} onClick={() => onOpenCollection?.(bestCollection)} />}
            </section>
          )}
          {show('genres') && (genres.length > 0 || filter === 'genres') && (
            <section>
              <h2 className="mb-3 text-xl font-semibold">Жанры</h2>
              {genres.length ? <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">{genres.map((genre) => <GenreTile key={genre.id} genre={genre} onOpen={onOpenGenre} />)}</div>
                : <p className="appearance-muted">Жанры не найдены</p>}
              {parents.filter((parent) => parent.children?.length).map((parent) => (
                <div key={parent.id} className="mt-4">
                  <h3 className="appearance-muted mb-2 text-sm">Популярные поджанры · {parent.name}</h3>
                  <div className="flex gap-2 overflow-x-auto pb-2">{parent.children.map((genre) => <button key={genre.id} type="button" className="appearance-button" onClick={() => onOpenGenre?.({ ...genre, parentId: parent.id })}>{genre.name}</button>)}</div>
                </div>
              ))}
            </section>
          )}
          {show('tracks') && (tracks.length > 0 || (!loading && data && filter === 'tracks')) && <section><h2 className="mb-3 text-xl font-semibold">Треки</h2>{renderTracks(visibleTracks)}</section>}
          {show('artists') && (artists.length > 0 || (!loading && data && filter === 'artists')) && (
            <section><h2 className="mb-3 text-xl font-semibold">Исполнители</h2>
              {artists.length ? <div className="flex flex-wrap gap-5">{artists.map((artist) => <ArtistCard key={artist.id} artist={artist} onOpen={onOpenArtist} />)}</div> : <p className="appearance-muted">Исполнители не найдены</p>}
            </section>
          )}
          {show('collections') && (collections.length > 0 || (!loading && data && filter === 'collections')) && (
            <section><h2 className="mb-3 text-xl font-semibold">Альбомы/плейлисты</h2>
              {collections.length ? <div className="flex flex-wrap gap-5">{collections.map((card) => <MediaCard key={`${card.kind}:${card.id}`} {...card} onClick={() => onOpenCollection?.(card)} />)}</div> : <p className="appearance-muted">Альбомы и плейлисты не найдены</p>}
            </section>
          )}
          {filter === 'all' && data && !loading && !data.error && !genres.length && !tracks.length && !artists.length && !collections.length && <p className="appearance-muted">Ничего не найдено. Попробуйте другой запрос.</p>}
        </>
      )}
    </div>
  );
}

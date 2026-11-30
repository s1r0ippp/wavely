import { useEffect, useState } from 'react';

import Cover from './Cover';
import MediaCard from './MediaCard';
import TrackList from './TrackList';

const noop = () => {};
const neverBanned = () => false;

export default function ArtistPage({ artist, onBack, onPlayTracks, onOpenCollection, currentKey, isPlaying, likedKeys, onMore = noop, followed = false, onToggleFollow, onToggleArtistBan, isArtistBanned = neverBanned }) {
  const requestKey = artist?.id || artist?.name;
  const [result, setResult] = useState(null);
  const id = artist?.id || (result?.requestedId === requestKey ? result.id : undefined);
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState(false);


  useEffect(() => {
    let alive = true;
    setResult(null);
    setExpanded(false);
    if (!requestKey) return;
    async function load() {
      try {
        let resolved = artist;
        if (!resolved.id && window.api?.runtime === 'tauri') resolved = { ...artist, id: artist.name };
        if (!resolved.id) {
          const catalog = await window.api.searchCatalog(artist.name);
          if (!alive) return;
          const normalize = (name) => String(name || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
          resolved = catalog?.artists?.find((item) => normalize(item.name) === normalize(artist.name));
          if (!resolved) throw new Error('Страница исполнителя не найдена.');
        }
        // Legacy/search IDs may identify an uploader rather than a Music artist.
        const lookup = window.api?.runtime === 'tauri' && artist?.name ? `name:${artist.name}` : resolved.id;
        const response = await window.api.getArtist(lookup);
        if (!alive) return;
        if (!response?.ok) throw new Error(response?.error || 'Не удалось загрузить исполнителя.');
        setResult({
          ...response,
          requestedId: requestKey,
          id: response.id || resolved.id,
          tracks: Array.isArray(response.tracks) ? response.tracks : [],
          sections: Array.isArray(response.sections) ? response.sections : [],
        });
      } catch (error) {
        if (alive) setResult({ requestedId: requestKey, error: error?.message || 'Не удалось загрузить исполнителя.' });
      }
    }
    load();
    return () => { alive = false; };
  }, [requestKey, retry]);

  const data = result?.requestedId === requestKey ? result : null;
  const loading = Boolean(requestKey && !data);
  const name = data?.name || artist?.name || 'Исполнитель';
  const cover = data?.cover || artist?.cover;
  const banned = isArtistBanned(name) || isArtistBanned(artist?.name || '');
  const tracks = banned ? [] : (data?.tracks || []).filter((track) => !isArtistBanned(track));
  const popular = tracks;
  const collapsed = popular.slice(0, 5);
  const extra = popular.slice(5);
  const sections = (banned ? [] : data?.sections || []).map((section) => ({
    ...section,
    items: (Array.isArray(section.items) ? section.items : []).filter((card) => {
      if (card.kind === 'track') return !isArtistBanned(card.track);
      if (card.kind === 'artist') return !isArtistBanned(card.name || card.title);
      return !isArtistBanned(card.artist?.name || card.artist || '');
    }),
  })).filter((section) => section.items.length > 0);


  return (
    <div className="flex w-full min-w-0 flex-col gap-7 pb-8 text-(--appearance-text)" aria-busy={loading}>
      {data?.warning && <p role="status" className="appearance-muted text-xs">{data.warning}</p>}
      <div><button type="button" className="appearance-button" onClick={onBack}>← Назад</button></div>
      <header className="flex flex-col items-start gap-6 sm:flex-row sm:items-center">
        <Cover src={cover} className="h-48 w-48 rounded-full shadow-lg lg:h-60 lg:w-60" />
        <div className="min-w-0">
          <p className="appearance-muted mb-2 text-sm">Исполнитель</p>
          <h1 className="wrap-break-word text-4xl font-bold lg:text-5xl">{name}</h1>
          <button type="button" disabled={banned || loading || !tracks.length} className="appearance-button appearance-primary mt-5" onClick={() => onPlayTracks?.(tracks, 0, `Микс · ${name}`)}>Слушать микс</button>
          {onToggleFollow && id && <button type="button" className="appearance-button mt-3 ml-2" aria-pressed={followed}
            onClick={() => onToggleFollow({ id, name, cover })}>{followed ? 'Вы подписаны' : 'Подписаться'}</button>}
          {typeof onToggleArtistBan === 'function' && (data?.name || artist?.name)?.trim() && (
            <button type="button" className="appearance-button mt-3 sm:ml-2" aria-pressed={banned}
              onClick={() => onToggleArtistBan(isArtistBanned(artist?.name || '') ? artist.name : name)}>
              {banned ? 'Разблокировать исполнителя' : 'Заблокировать исполнителя'}
            </button>
          )}
          <p className="appearance-muted mt-2 text-xs" role={banned ? 'status' : undefined}>
            {banned ? 'Исполнитель заблокирован. Его песни скрыты для вас; блокировку можно отменить здесь.'
              : 'Микс воспроизводит доступные треки исполнителя, а не радиостанцию.'}
          </p>
        </div>
      </header>

      {loading && <p role="status" className="appearance-muted">Загружаем исполнителя…</p>}
      {data?.error && <div role="alert" className="flex flex-wrap items-center gap-3"><p className="appearance-error">{data.error}</p><button type="button" className="appearance-button" onClick={() => setRetry((value) => value + 1)}>Повторить</button></div>}

      {data && !data.error && !banned && (
        <>
          <section>
            <h2 className="mb-3 text-xl font-semibold">Популярные треки</h2>
            <TrackList isArtistBanned={isArtistBanned} showGlobalViews items={collapsed.map((track, i) => ({ track, i }))} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}
              onPlay={(index) => onPlayTracks?.(popular, index, `Популярное · ${name}`)} onMore={onMore} emptyText="Доступных треков пока нет" />
            {extra.length > 0 && <>
              <div className="genre-expansion" data-expanded={expanded} inert={!expanded ? '' : undefined} aria-hidden={!expanded}>
                <div className="min-h-0 overflow-hidden"><TrackList isArtistBanned={isArtistBanned} showGlobalViews items={extra.map((track, i) => ({ track, i: i + 5 }))}
                  currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys} onMore={onMore}
                  onPlay={(index) => onPlayTracks?.(popular, index, `Популярное · ${name}`)} /></div>
              </div>
              <button className="mt-2 px-2 py-1 text-sm text-[var(--appearance-accent)] hover:underline" aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}>{expanded ? 'Показать меньше' : 'Показать больше'}</button>
            </>}
          </section>
          {sections.map((section, index) => (
            <section key={`${section.title}:${index}`}>
              {section.title && <h2 className="mb-3 text-xl font-semibold">{section.title}</h2>}
              <div className="flex flex-wrap gap-5">
                {section.items.map((card) => <MediaCard key={`${card.kind}:${card.id}`} {...card} onClick={() => onOpenCollection?.(card)} />)}
              </div>
            </section>
          ))}
          {!sections.length && <p className="appearance-muted text-sm">Дополнительные подборки не найдены.</p>}

        </>
      )}
    </div>
  );
}

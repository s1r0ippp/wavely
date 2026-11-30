import { Fragment, memo, useMemo } from 'react';
import Cover from './Cover';
import ArtistCredits from './ArtistCredits';
import { formatTime } from '../lib/format';
import { trackKey } from '../lib/library';
import { IconHeart, IconMore, IconPlay } from './Icons';

const Equalizer = () => (
  <span className="eq" aria-label="Играет">
    <span /><span /><span />
  </span>
);

const neverBanned = () => false;

const artistName = (track) => track.artist?.trim() || 'Неизвестный исполнитель';
const artistKey = (track) => artistName(track).toLocaleLowerCase();

const TrackRow = memo(function TrackRow({ track, i, active, isPlaying, liked, onPlay, onMore, onOpenArtist, showGlobalViews }) {
  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        onClick={() => onPlay(i)}
        onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    onPlay(i);
                  }
                }}
        onContextMenu={(e) => {
          e.preventDefault();
          onMore(e, track);
        }}
        className={`group flex cursor-pointer items-center gap-4 rounded-xl px-4 py-2.5 transition-colors ${
          active ? 'bg-white/10' : 'hover:bg-white/5'
        }`}
      >
        <span className="flex w-6 shrink-0 justify-center text-sm tabular-nums text-white/40">
          {active && isPlaying ? (
            <Equalizer />
          ) : active ? (
            <IconPlay className="h-3.5 w-3.5 text-white" />
          ) : (
            <>
              <span className="group-hover:hidden">{i + 1}</span>
              <IconPlay className="hidden h-3.5 w-3.5 text-white group-hover:block" />
            </>
          )}
        </span>

        <Cover src={track.cover} className="h-9 w-9 shrink-0 rounded-md" />

        <div className="min-w-0 flex-1">
          <p className={`truncate text-sm font-medium ${active ? 'text-white' : 'text-white/90'}`}>{track.title}</p>
          <ArtistCredits track={track} onOpenArtist={onOpenArtist} className="block truncate text-xs text-white/45" />

        </div>

        {showGlobalViews && <span className="hidden shrink-0 text-xs tabular-nums appearance-muted sm:block" title="Просмотры по данным YouTube Music, не суммарные стримы артиста">
          {track.globalViewsLabel ? `${track.globalViewsLabel} · YouTube` : 'Просмотры недоступны'}
        </span>}
        {liked && <IconHeart filled className="h-3.5 w-3.5 shrink-0 text-fuchsia-300/80" />}
        <span className="text-xs tabular-nums text-white/40">{formatTime(track.duration)}</span>
        <button
          type="button"
          aria-label="Действия с треком"
          title="Действия"
          onClick={(e) => {
            e.stopPropagation();
            onMore(e, track);
          }}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-white/30 transition-colors hover:bg-white/10 hover:text-white"
        >
          <IconMore className="h-5 w-5" />
        </button>
      </div>
    </li>
  );
});

export default function TrackList({ items, currentKey, isPlaying, likedKeys, onPlay, onMore, onOpenArtist, emptyText, groupByArtist = false, showGlobalViews = false, isArtistBanned = neverBanned }) {
  const { groups, ordered } = useMemo(() => {
    const groups = new Map();
    // Keep caller indices: the parent owns the playback array and its ban guard.
    const visibleItems = items.filter(({ track }) => !isArtistBanned(track));
    if (groupByArtist) {
      for (const item of visibleItems) {
        const key = artistKey(item.track);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
    }
    const ordered = groupByArtist
      ? [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, 'ru')).flatMap(([, group]) => group)
      : visibleItems;
    return { groups, ordered };
  }, [items, groupByArtist, isArtistBanned]);

  if (!ordered.length) {
    return <div className="px-6 py-16 text-center text-sm text-white/40">{emptyText}</div>;
  }

  return (
    <ul className="p-2">
      {ordered.map(({ track, i }, position) => {
        const key = trackKey(track);
        const active = key === currentKey;
        return (
          <Fragment key={`${key}-${i}`}>
            {groupByArtist && (position === 0 || artistKey(ordered[position - 1].track) !== artistKey(track)) && (
              <li className="flex items-center justify-between border-b border-white/10 px-4 pb-2 pt-5">
                <h2 className="text-sm font-semibold text-white/85">{artistName(track)}</h2>
                <span className="text-xs text-white/40">Треков: {groups.get(artistKey(track)).length}</span>
              </li>
            )}
            <TrackRow
              track={track}
              i={i}
              active={active}
              isPlaying={active && isPlaying}
              liked={!!likedKeys?.has(key)}
              onPlay={onPlay}
              onMore={onMore}
              onOpenArtist={onOpenArtist}
              showGlobalViews={showGlobalViews}
            />
          </Fragment>
        );
      })}
    </ul>
  );
}

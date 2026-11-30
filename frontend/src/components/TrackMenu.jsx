import { useState } from 'react';
import { IconClose, IconHeart, IconPlaylistAdd, IconPlus, IconRefresh, IconTrash } from './Icons';

const item =
  'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-white/85 transition-colors hover:bg-white/10 hover:text-white';

export default function TrackMenu({
  x,
  y,
  track,
  liked,
  disliked,
  artistBanned = false,
  onToggleArtistBan,
  playlists,
  removableFrom, // id плейлиста, из которого можно удалить трек (или null)
  onToggleLike,
  onToggleDislike,
  onPlayNext,
  onEnqueue,
  onChooseVersion,
  onAddTo,
  onNewPlaylist,
  onRemove,
  onClose,
}) {
  const [showLists, setShowLists] = useState(false);

  const W = 248;
  const left = Math.max(8, Math.min(x, window.innerWidth - W - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - 320));

  const act = (fn) => () => {
    fn();
    onClose();
  };

  return (
    <>
      <div className="fixed inset-0 z-[55]" onMouseDown={onClose} onContextMenu={(e) => e.preventDefault()} />
      <div
        className="glass fixed z-[56] max-h-[60vh] overflow-y-auto rounded-xl bg-[var(--appearance-menu)] p-1.5 shadow-2xl"
        style={{ left, top, width: W }}
      >
        <p className="truncate px-3 py-1.5 text-xs text-white/40">{track.title}</p>

        <button className={item} onClick={act(onToggleLike)}>
          <IconHeart filled={liked} className="h-4 w-4" />
          {liked ? 'Убрать из любимых' : 'В любимые'}
        </button>

        {typeof onToggleDislike === 'function' && (
          <button className={item} onClick={act(onToggleDislike)}>
            {disliked ? <IconRefresh className="h-4 w-4 shrink-0" /> : <IconClose className="h-4 w-4 shrink-0" />}
            {disliked ? 'Отменить исключение трека и исполнителя' : 'Не рекомендовать трек и исполнителя'}
          </button>
        )}

        {typeof onToggleArtistBan === 'function' && (
          <button
            type="button"
            className={item}
            aria-label={`${artistBanned ? 'Разблокировать исполнителя' : 'Заблокировать исполнителя'}: ${track.artist}`}
            onClick={act(onToggleArtistBan)}
          >
            {artistBanned ? <IconRefresh className="h-4 w-4 shrink-0" /> : <IconClose className="h-4 w-4 shrink-0" />}
            <span className="min-w-0">
              <span className="block">{artistBanned ? 'Разблокировать исполнителя' : 'Заблокировать исполнителя'}</span>
              <span className="block truncate text-xs text-[var(--appearance-muted)]" title={track.artist}>{track.artist}</span>
            </span>
          </button>
        )}

        {onChooseVersion && <button className={item} onClick={act(onChooseVersion)}>Выбрать другую версию</button>}
        {onPlayNext && <button className={item} onClick={act(onPlayNext)}>Играть следующим</button>}
        {onEnqueue && <button className={item} onClick={act(onEnqueue)}>В конец очереди</button>}
        <button className={item} onClick={() => setShowLists((v) => !v)}>
          <IconPlaylistAdd className="h-4 w-4" />
          Добавить в плейлист
        </button>

        {showLists && (
          <div className="mb-1 ml-3 border-l border-white/10 pl-1.5">
            {playlists.map((p) => (
              <button key={p.id} className={item} onClick={act(() => onAddTo(p.id))}>
                <span className="truncate">{p.title}</span>
              </button>
            ))}
            <button className={item} onClick={act(onNewPlaylist)}>
              <IconPlus className="h-4 w-4" />
              Новый плейлист…
            </button>
          </div>
        )}

        {removableFrom && (
          <button className={`${item} text-red-200/90 hover:text-red-100`} onClick={act(onRemove)}>
            <IconTrash className="h-4 w-4" />
            Удалить из плейлиста
          </button>
        )}
      </div>
    </>
  );
}

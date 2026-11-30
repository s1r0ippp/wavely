import { plural } from '../lib/format';
import { trackKey } from '../lib/library';
import Cover from './Cover';
import { IconCheck, IconHeart, IconPlus } from './Icons';

const W = 288;
const rowCls =
  'flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left text-sm text-white/85 transition-colors hover:bg-white/10 hover:text-white';

function Row({ thumb, title, hint, badge, checked, onClick }) {
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} onClick={onClick} className={rowCls}>
      {thumb}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate">{title}</span>
          {badge}
        </span>
        <span className="block truncate text-xs text-white/40">{hint}</span>
      </span>
      {checked && <IconCheck className="h-4 w-4 shrink-0 text-emerald-300" />}
    </button>
  );
}


/**
 * Всплывающее меню у кнопки «лайк»: в какие плейлисты добавить трек.
 * Строка работает как переключатель: нет в плейлисте, значит добавить, есть, значит убрать.
 * rect: координаты кнопки { left, top, bottom }, от неё открывается меню.
 */
export default function PlaylistPicker({
  rect,
  track,
  liked,
  playlists,
  onToggleLike,
  onTogglePlaylist,
  onNewPlaylist,
  onClose,
}) {
  const key = trackKey(track);
  const count = (n) => `${n} ${plural(n, ['трек', 'трека', 'треков'])}`;

  const sorted = playlists;

  const left = Math.max(8, Math.min(rect.left, window.innerWidth - W - 8));
  const openUp = rect.top > 340; // у нижней панели плеера открываем вверх
  const maxHeight = Math.min(420, Math.max(180, openUp ? rect.top - 16 : window.innerHeight - rect.bottom - 24));
  const pos = openUp ? { left, bottom: window.innerHeight - rect.top + 8 } : { left, top: rect.bottom + 8 };

  return (
    <>
      <div className="fixed inset-0 z-[55]" onMouseDown={onClose} onContextMenu={(e) => e.preventDefault()} />
      <div
        role="menu"
        aria-label="Добавить в плейлист"
        className="glass fixed z-[56] flex flex-col overflow-hidden rounded-xl bg-[var(--appearance-menu)] shadow-2xl"
        style={{ ...pos, width: W, maxHeight }}
      >
        <div className="border-b border-white/10 px-4 py-3">
          <p className="text-[11px] uppercase tracking-wide text-white/40">Добавить в…</p>
          <p className="truncate text-sm font-medium">{track.title}</p>
          <p className="truncate text-xs text-white/45">{track.artist}</p>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          <Row
            thumb={
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-fuchsia-500/60 to-indigo-500/60">
                <IconHeart filled className="h-4 w-4 text-white" />
              </span>
            }
            title="Любимые треки"
            hint={liked ? 'В избранном' : 'Добавить в избранное'}
            checked={liked}
            onClick={onToggleLike}
          />

          {sorted.map((p) => (
            <Row
              key={p.id}
              thumb={<Cover src={p.cover || p.tracks[0]?.cover} className="h-9 w-9 rounded-md" />}
              title={p.title}

              hint={count(p.tracks.length)}
              checked={p.tracks.some((t) => trackKey(t) === key)}
              onClick={() => onTogglePlaylist(p.id)}
            />
          ))}
        </div>

        <div className="border-t border-white/10 p-1.5">
          <button type="button" className={rowCls} onClick={onNewPlaylist}>
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-white/10">
              <IconPlus className="h-4 w-4" />
            </span>
            Новый плейлист…
          </button>
        </div>
      </div>
    </>
  );
}

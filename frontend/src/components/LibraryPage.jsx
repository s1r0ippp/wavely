import Cover from './Cover';
import { IconHeart, IconPlus } from './Icons';
import { plural } from '../lib/format';
import { PROVIDER_NAMES } from '../lib/library';

const neverBanned = () => false;

const count = (n) => `${n} ${plural(n, ['трек', 'трека', 'треков'])}`;

export default function LibraryPage({ playlists, likedCount, onOpenLiked, onOpenPlaylist, onNew, isArtistBanned = neverBanned }) {
  return (
    <div className="flex flex-col gap-5 pb-4">
      <div className="flex items-center justify-between px-1">
        <h1 className="text-3xl font-bold">Плейлисты</h1>
        <button
          onClick={onNew}
          className="glass flex items-center gap-2 rounded-xl px-4 py-2 text-sm transition-colors hover:bg-white/10"
        >
          <IconPlus className="h-4 w-4" /> Новый плейлист
        </button>
      </div>

      <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-4 px-1">
        <button onClick={onOpenLiked} className="group text-left">
          <div className="flex aspect-square w-full items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-500/60 to-indigo-500/60 shadow-lg transition-transform group-hover:scale-[1.02]">
            <IconHeart filled className="h-12 w-12 text-white" />
          </div>
          <p className="mt-2 truncate text-sm font-medium text-white/90">Любимые треки</p>
          <p className="truncate text-xs text-white/45">{count(likedCount)}</p>
        </button>

        {playlists.map((p) => (
          <button key={p.id} onClick={() => onOpenPlaylist(p.id)} className="group text-left">
            <Cover
              src={p.cover || p.tracks[0]?.cover}
              className="aspect-square w-full rounded-xl shadow-lg transition-transform group-hover:scale-[1.02]"
            />
            <p className="mt-2 truncate text-sm font-medium text-white/90">{p.title}</p>
            <p className="truncate text-xs text-white/45">
              {count(p.tracks.filter((track) => !isArtistBanned(track)).length)} · {PROVIDER_NAMES[p.provider] || PROVIDER_NAMES.custom}
            </p>
          </button>
        ))}
      </div>

      {!playlists.length && (
        <p className="max-w-xl px-1 text-sm leading-relaxed text-white/40">
          Здесь появятся плейлисты, импортированные по ссылке (YouTube / YouTube Music, Spotify, Deezer), и созданные вами.
          Отметьте трек сердечком, и он попадёт в «Любимые треки».
        </p>
      )}
    </div>
  );
}

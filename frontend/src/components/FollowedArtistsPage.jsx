import Cover from './Cover';

const neverBanned = () => false;

/** onOpenArtist receives the complete persisted artist ({ id, name, cover, followedAt }). */
export default function FollowedArtistsPage({ artists = [], onOpenArtist, isArtistBanned = neverBanned }) {
  const visibleArtists = artists.filter((artist) => !isArtistBanned(artist.name));
  return (
    <section className="flex flex-col gap-5 pb-4">
      <header className="px-1">
        <h1 className="text-3xl font-bold">Любимые исполнители</h1>
        <p className="mt-2 text-sm text-white/45">Исполнители, на которых вы подписаны · {visibleArtists.length}</p>
      </header>
      {visibleArtists.length ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-5 px-1">
          {visibleArtists.map((artist) => (
            <button key={artist.id} type="button" onClick={() => onOpenArtist?.(artist)}
              className="group rounded-xl p-2 text-left transition-colors hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-current">
              <Cover src={artist.cover} className="aspect-square w-full rounded-full shadow-lg transition-transform group-hover:scale-[1.02]" />
              <p className="mt-3 truncate text-sm font-medium" title={artist.name}>{artist.name}</p>
              <p className="mt-1 text-xs text-white/45">Исполнитель</p>
            </button>
          ))}
        </div>
      ) : (
        <div className="glass rounded-2xl p-8 text-center">
          <p className="font-medium">Пока нет подписок</p>
          <p className="mt-2 text-sm text-white/45">Подпишитесь на исполнителя на его странице — он появится здесь.</p>
        </div>
      )}
    </section>
  );
}

import Backdrop from './Backdrop';
import ArtistCredits from './ArtistCredits';
import Controls from './Controls';
import ExcludeButton from './ExcludeButton';
import Cover from './Cover';
import IconButton from './IconButton';
import { IconChevronDown, IconHeart, IconSpinner } from './Icons';
import Lyrics from './Lyrics';
import SeekBar from './SeekBar';
import Volume from './Volume';

const toolBtn =
  'glass flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs text-white/70 transition-colors hover:bg-white/10 hover:text-white';

export default function FullscreenPlayer({
  track,
  hasTrack,
  player,
  liked,
  onLike,
  excluded,
  onExclude,
  lrc,
  onLrcFile,
  onTranscribe,
  transcribing,
  lyricsStatus,
  error,
  onClose,
  onOpenArtist,
}) {
  return (
    <div className="absolute inset-0 z-40 overflow-hidden bg-[var(--appearance-background)]">
      <Backdrop cover={track.cover} dim={0.55} />

      {/* Зона перетаскивания окна */}
      <div className="absolute inset-x-0 top-0 z-10 h-10 [-webkit-app-region:drag]" />
      <IconButton
        label="Свернуть"
        onClick={onClose}
        className="absolute left-4 top-2 z-20 [-webkit-app-region:no-drag]"
      >
        <IconChevronDown className="h-5 w-5" />
      </IconButton>

      <div className="relative z-10 flex h-full items-center gap-14 px-14 pb-8 pt-14">
        <section className="flex w-[min(360px,42vh)] shrink-0 flex-col gap-5">
          <Cover src={track.cover} className="aspect-square w-full rounded-2xl shadow-2xl" />

          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-xl font-bold">{track.title}</h2>
              <ArtistCredits track={track} onOpenArtist={onOpenArtist} disabled={!hasTrack} className="block truncate text-sm text-white/55" />
            </div>
            <IconButton active={liked} label="Нравится" onClick={onLike}>
              <IconHeart filled={liked} className="h-5 w-5" />
            </IconButton>
            <ExcludeButton active={excluded} onClick={onExclude} disabled={!hasTrack} />
          </div>

          <SeekBar currentTime={player.currentTime} duration={player.duration} buffered={player.buffered} onSeek={player.seek} />

          <div className="flex justify-center">
            <Controls player={player} extended />
          </div>

          <Volume player={player} />
        </section>

        {/* Колонка с текстом */}
        <div className="relative h-full min-w-0 flex-1">
          <section className="h-full [mask-image:linear-gradient(to_bottom,transparent,black_15%,black_85%,transparent)]">
            <Lyrics
              currentTime={player.currentTime}
              lrc={lrc}
              onSeek={player.seek}
              emptyText={
                transcribing
                  ? 'Распознаю текст… это может занять до минуты'
                  : lyricsStatus === 'loading'
                    ? 'Ищу текст…'
                    : lyricsStatus === 'missing'
                      ? 'Текст не найден в LRCLIB. Загрузите файл .lrc'
                      : 'Текста пока нет. Загрузите файл .lrc'
              }
            />
          </section>

          <div className="absolute right-0 top-0 z-10 flex flex-col items-end gap-2">
            <div className="flex gap-2">
              {window.api?.runtime !== 'tauri' && <button
                type="button"
                onClick={onTranscribe}
                disabled={!hasTrack || transcribing}
                className={`${toolBtn} disabled:cursor-not-allowed disabled:opacity-50`}
              >
                {transcribing && <IconSpinner className="h-3.5 w-3.5 animate-spin" />}
                {transcribing ? 'Распознаю…' : 'Распознать текст'}
              </button>}
              <label className={`${toolBtn} cursor-pointer`}>
                {lrc ? 'Заменить .lrc' : 'Загрузить .lrc'}
                <input type="file" accept=".lrc,.txt" onChange={onLrcFile} className="hidden" />
              </label>
            </div>
            {error && (
              <p className="max-w-xs rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                {error}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

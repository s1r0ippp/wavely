import Controls from './Controls';
import ArtistCredits from './ArtistCredits';
import ExcludeButton from './ExcludeButton';
import Cover from './Cover';
import IconButton from './IconButton';
import { IconHeart, IconLyrics, IconMiniPlayer, IconShuffle } from './Icons';
import SeekBar from './SeekBar';
import RepeatButton from './RepeatButton';
import Volume from './Volume';
import SleepTimerButton from './SleepTimerButton';
import SpeedButton from './SpeedButton';

export default function PlayerBar({ track, player, liked, onLike, excluded, onExclude, hasTrack, onOpenLyrics, onOpenArtist, onOpenMiniPlayer, miniPlayerVisible = false, sleep }) {
  return (
    <footer className="liquid-glass-panel relative z-10 grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(240px,1.2fr)_auto] items-center gap-4 rounded-2xl px-4 py-2.5">
      <div className="flex min-w-0 items-center gap-3">
        <button type="button" disabled={!hasTrack || !track.artist?.trim()} onClick={() => onOpenArtist?.()}
          aria-label={`Похожие песни · ${track.artist || track.title}`} title="Открыть похожие песни"
          className="shrink-0 rounded-lg transition hover:opacity-80 disabled:cursor-default disabled:hover:opacity-100">
          <Cover src={track.cover} className="h-11 w-11 rounded-lg" />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{track.title}</p>
          <ArtistCredits track={track} onOpenArtist={onOpenArtist} disabled={!hasTrack}
            className="block max-w-full truncate text-left text-xs text-white/50" />
        </div>
        <IconButton active={liked} label="Нравится" onClick={onLike}>
          <IconHeart filled={liked} className="h-5 w-5" />
        </IconButton>
        <ExcludeButton active={excluded} onClick={onExclude} disabled={!hasTrack} />
      </div>

      <div className="flex flex-col items-center gap-1">
        <Controls player={player} />
        <SeekBar
          currentTime={player.currentTime}
          duration={player.duration}
          buffered={player.buffered}
          onSeek={player.seek}
          className="w-full max-w-md"
        />
      </div>

      <div className="flex shrink-0 items-center justify-end gap-1">
        <IconButton active={player.shuffle} label="Перемешать" onClick={player.toggleShuffle}>
          <IconShuffle className="h-5 w-5" />
        </IconButton>
        <RepeatButton player={player} />
        <SpeedButton player={player} />
        <IconButton active={miniPlayerVisible} label={miniPlayerVisible ? 'Скрыть мини-плеер' : 'Открыть мини-плеер'} onClick={onOpenMiniPlayer}>
          <IconMiniPlayer className="h-5 w-5" />
        </IconButton>
        {sleep && <SleepTimerButton sleep={sleep} />}
        <IconButton label="Текст песни" onClick={onOpenLyrics}>
          <IconLyrics className="h-5 w-5" />
        </IconButton>
        <Volume player={player} />
      </div>
    </footer>
  );
}

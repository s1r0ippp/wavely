import IconButton from './IconButton';
import RepeatButton from './RepeatButton';
import { IconNext, IconPause, IconPlay, IconPrev, IconShuffle, IconSpinner } from './Icons';

export default function Controls({ player, extended = false }) {
  return (
    <div className="flex items-center gap-2">
      {extended && (
        <IconButton active={player.shuffle} label="Перемешать" onClick={player.toggleShuffle}>
          <IconShuffle className="h-5 w-5" />
        </IconButton>
      )}
      <IconButton label="Предыдущий" onClick={player.prev}>
        <IconPrev className="h-5 w-5" />
      </IconButton>
      <button
        type="button"
        onClick={player.toggle}
        aria-label={player.isPlaying ? 'Пауза' : 'Играть'}
        className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-black transition hover:scale-105 active:scale-95"
      >
        {player.isLoading ? (
          <IconSpinner className="h-5 w-5 animate-spin" />
        ) : player.isPlaying ? (
          <IconPause className="h-5 w-5" />
        ) : (
          <IconPlay className="h-5 w-5 translate-x-px" />
        )}
      </button>
      <IconButton label="Следующий" onClick={player.next}>
        <IconNext className="h-5 w-5" />
      </IconButton>
      {extended && (
        <RepeatButton player={player} />
      )}
    </div>
  );
}

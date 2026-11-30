import IconButton from './IconButton';
import { IconRepeat } from './Icons';

const LABELS = {
  off: 'Повтор выключен — включить повтор трека',
  one: 'Повтор трека — включить повтор списка',
  all: 'Повтор списка — выключить повтор',
};

export default function RepeatButton({ player }) {
  return (
    <IconButton
      active={player.repeat !== 'off'}
      label={LABELS[player.repeat]}
      aria-pressed={player.repeat !== 'off'}
      onClick={player.toggleRepeat}
      className="relative"
    >
      <IconRepeat className="h-5 w-5" />
      {player.repeat === 'one' && (
        <span className="absolute right-0.5 top-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white text-[9px] font-bold leading-none text-black">1</span>
      )}
    </IconButton>
  );
}

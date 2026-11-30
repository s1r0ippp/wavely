import IconButton from './IconButton';
import { IconVolume, IconVolumeOff } from './Icons';

export default function Volume({ player, className = '' }) {
  const v = player.muted ? 0 : player.volume;
  return (
    <div className={`flex shrink-0 items-center gap-1 ${className}`}>
      <IconButton label={v === 0 ? 'Включить звук' : 'Выключить звук'} onClick={player.toggleMute}>
        {v === 0 ? <IconVolumeOff className="h-5 w-5" /> : <IconVolume className="h-5 w-5" />}
      </IconButton>
      <input
        type="range"
        className="volume-range h-5 w-24 shrink-0 cursor-pointer appearance-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-white/50"
        min={0}
        max={1}
        step={0.01}
        value={v}
        style={{ '--p': `${v * 100}%` }}
                title={`Громкость: ${Math.round(v * 100)}%`}
                aria-valuetext={`${Math.round(v * 100)}%`}
        onChange={(e) => player.setVolume(Number(e.target.value))}
        aria-label="Громкость"
      />
    </div>
  );
}

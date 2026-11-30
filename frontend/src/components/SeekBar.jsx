import { formatTime } from '../lib/format';

export default function SeekBar({ currentTime, duration, buffered = [], onSeek, className = '' }) {
  const max = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const pct = max ? Math.max(0, Math.min(100, (currentTime / max) * 100)) : 0;
  const base = 'rgba(255, 255, 255, 0.15)';
  const buffer = 'rgba(255, 255, 255, 0.35)';
  const stops = [`#fff 0%`, `#fff ${pct}%`];
  const ranges = max ? buffered
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .map(([start, end]) => [Math.max(pct, (start / max) * 100), Math.min(100, (end / max) * 100)])
    .filter(([start, end]) => end > start)
    .sort(([a], [b]) => a - b) : [];
  let cursor = pct;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    if (start > cursor) stops.push(`${base} ${cursor}%`, `${base} ${start}%`);
    stops.push(`${buffer} ${Math.max(cursor, start)}%`, `${buffer} ${end}%`);
    cursor = end;
  }
  if (cursor < 100) stops.push(`${base} ${cursor}%`, `${base} 100%`);
  return (
    <div className={`flex items-center gap-3 text-[11px] tabular-nums text-white/50 ${className}`}>
      <span className="w-9 text-right">{formatTime(currentTime)}</span>
      <input
        type="range"
        className="range min-w-0 flex-1"
        min={0}
        max={max}
        step={0.1}
        value={Math.min(currentTime, max)}
        style={{ background: `linear-gradient(to right, ${stops.join(', ')})` }}
        onChange={(e) => onSeek(Number(e.target.value))}
        aria-label="Позиция в треке"
      />
      <span className="w-9">{formatTime(duration)}</span>
    </div>
  );
}

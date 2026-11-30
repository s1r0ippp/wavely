import Cover from './Cover';
import { IconPlay } from './Icons';

export default function MediaCard({ cover, title, subtitle, kind = 'track', onClick, onHover }) {
  return (
    <button type="button" onClick={onClick} onMouseEnter={onHover} className="group w-40 shrink-0 text-left">
      <div className="relative">
        <Cover src={cover} className="aspect-square w-full rounded-xl shadow-lg" />
        <span className="absolute bottom-2 right-2 flex h-9 w-9 translate-y-1 items-center justify-center rounded-full bg-white text-black opacity-0 shadow-lg transition-all group-hover:translate-y-0 group-hover:opacity-100">
          <IconPlay className="h-4 w-4 translate-x-px" />
        </span>
      </div>
      <p className="mt-2 truncate text-sm font-medium text-white/90">{title}</p>
      <p className="truncate text-xs text-white/45">
        {kind === 'album' ? 'Альбом' : kind === 'playlist' ? 'Плейлист' : ''}
        {kind !== 'track' && subtitle ? ' · ' : ''}
        {subtitle}
      </p>
    </button>
  );
}

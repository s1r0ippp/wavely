import { Fragment } from 'react';
import { artistCreditParts } from '../lib/artists';

export default function ArtistCredits({ track, onOpenArtist, className = '', disabled = false }) {
  return (
    <span className={className}>
      {artistCreditParts(track).map(({ text, artist }, index) => (
        <Fragment key={index}>
          {artist && onOpenArtist && !disabled ? (
            <button
              type="button"
              title={`Открыть исполнителя · ${artist.name}`}
              className="rounded-sm text-left hover:text-[var(--appearance-accent)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--appearance-accent)]"
              onPointerDown={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
              onKeyUp={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onOpenArtist(artist);
              }}
            >{text}</button>
          ) : text}
        </Fragment>
      ))}
    </span>
  );
}

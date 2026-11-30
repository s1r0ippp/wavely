import { useEffect } from 'react';
import { detectGenre, GENRE_EQ } from '../lib/genre-eq';
import { setAutoEq } from '../lib/audio-fx';

// Динамический эквалайзер: подбирает кривую под жанр текущего трека.
export default function useGenreEq(track, hint, enabled) {
  const id = track?.id;
  const title = track?.title;
  const artist = track?.artist;
  useEffect(() => {
    if (!enabled || !id) { setAutoEq(null, null); return; }
    const genre = detectGenre({ title, artist }, hint);
    setAutoEq(genre, genre ? GENRE_EQ[genre] : null);
  }, [enabled, id, title, artist, hint]);
  useEffect(() => () => setAutoEq(null, null), []);
}

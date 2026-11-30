const nameKey = (name) => name.toLocaleLowerCase();

export function artistCredits(track) {
  const structured = Array.isArray(track?.artists)
    ? track.artists.filter((artist) => artist && typeof artist.name === 'string' && artist.name.trim())
    : [];
  const candidates = structured.length
    ? structured.map((artist) => ({ ...artist, name: artist.name.trim() }))
    : (typeof track?.artist === 'string' ? track.artist : '')
      .split(/\s*,\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/iu)
      .map((name) => ({ name: name.trim() }));
  const seen = new Set();
  return candidates.filter(({ name }) => {
    const key = nameKey(name);
    if (!name || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Keep the original credit punctuation rather than rebuilding it with commas.
export function artistCreditParts(track) {
  const artists = artistCredits(track);
  const display = typeof track?.artist === 'string' && track.artist.trim()
    ? track.artist : artists.map(({ name }) => name).join(', ');
  if (!artists.length) return [{ text: display }];
  const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${artists.map(({ name }) => escape(name)).sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  const parts = [];
  let offset = 0;
  for (const match of display.matchAll(pattern)) {
    if (match.index > offset) parts.push({ text: display.slice(offset, match.index) });
    parts.push({ text: match[0], artist: artists.find(({ name }) => nameKey(name) === nameKey(match[0])) });
    offset = match.index + match[0].length;
  }
  if (offset < display.length) parts.push({ text: display.slice(offset) });
  return parts;
}

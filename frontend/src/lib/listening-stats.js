// UTC calendar buckets: today plus the preceding 89 days, not an event log.
export const RETENTION_DAYS = 90;
export const MAX_TRACKS_PER_DAY = 500;
const DAY_MS = 86400000;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const positive = (value) => Number.isFinite(value) && value > 0 ? value : 0;
const dayKey = (now) => new Date(now).toISOString().slice(0, 10);
const firstDay = (now, days) => dayKey(Date.parse(`${dayKey(now)}T00:00:00Z`) - (days - 1) * DAY_MS);
const validId = (id) => (typeof id === 'string' && id.trim() !== '') || (typeof id === 'number' && Number.isFinite(id));
const metadata = (track) => ({
  id: track.id,
  source: track.source || 'unknown',
  title: track.title || '',
  artist: track.artist || '',
  album: track.album || '',
  cover: track.cover || '',
  duration: positive(track.duration),
  ...(track.ytId ? { ytId: track.ytId } : {}),
});

export function normalizeStats(stats, now = Date.now()) {
  const days = {};
  const start = firstDay(now, RETENTION_DAYS);
  const end = dayKey(now);
  for (const [date, day] of Object.entries(object(stats?.days) ? stats.days : {}).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < start || date > end ||
        !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) || dayKey(Date.parse(`${date}T00:00:00Z`)) !== date || !object(day)) continue;
    const tracks = {};
    for (const entry of Object.values(object(day.tracks) ? day.tracks : {})) {
      if (!object(entry) || !object(entry.track) || !validId(entry.track.id)) continue;
      const track = metadata(entry.track);
      const key = `${track.source}:${track.id}`;
      if (!Object.hasOwn(tracks, key) && Object.keys(tracks).length >= MAX_TRACKS_PER_DAY) continue;
      tracks[key] = { track, seconds: positive(entry.seconds), count: Math.floor(positive(entry.count)) };
    }
    const entries = Object.values(tracks);
    days[date] = {
      seconds: Math.max(positive(day.seconds), entries.reduce((sum, t) => sum + t.seconds, 0)),
      count: Math.max(Math.floor(positive(day.count)), entries.reduce((sum, t) => sum + t.count, 0)),
      tracks,
    };
  }
  return { days };
}

/** Seconds are deltas, never playback position or duration. The caller owns play deduplication:
 * pass countPlay=true exactly once per playback after >=20 listened seconds (including replays).
 * A zero-second count-only update is supported; negative/non-finite deltas are ignored.
 */
export function recordListening(stats, track, seconds, { countPlay = false, now = Date.now() } = {}) {
  if (!track || !validId(track.id) || !Number.isFinite(seconds) || seconds < 0 || (!seconds && !countPlay)) return stats;
  const next = normalizeStats(stats, now);
  const date = dayKey(now);
  const day = next.days[date] || { seconds: 0, count: 0, tracks: {} };
  const key = `${track.source || 'unknown'}:${track.id}`;
  const previous = day.tracks[key];
  const count = countPlay === true ? 1 : 0;
  const tracks = { ...day.tracks };
  if (previous || Object.keys(tracks).length < MAX_TRACKS_PER_DAY) {
    tracks[key] = { track: metadata(track), seconds: (previous?.seconds || 0) + seconds, count: (previous?.count || 0) + count };
  }
  next.days[date] = { seconds: day.seconds + seconds, count: day.count + count, tracks };
  return next;
}

/** Week/month mean 7/30 UTC calendar days including today. Unique/top lists use retained metadata. */
export function summarizeStats(stats, period = 'week', now = Date.now()) {
  const days = period === 'month' ? 30 : 7;
  const start = firstDay(now, days);
  const tracks = new Map();
  let seconds = 0;
  let count = 0;
  for (const [date, day] of Object.entries(normalizeStats(stats, now).days)) {
    if (date < start) continue;
    seconds += day.seconds;
    count += day.count;
    for (const [key, entry] of Object.entries(day.tracks)) {
      const previous = tracks.get(key);
      tracks.set(key, { key, track: entry.track, seconds: (previous?.seconds || 0) + entry.seconds, count: (previous?.count || 0) + entry.count });
    }
  }
  const listened = [...tracks.values()].filter((t) => t.seconds > 0 || t.count > 0);
  const topTracks = listened.filter((t) => t.count > 1)
    .sort((a, b) => b.count - a.count || b.seconds - a.seconds || a.key.localeCompare(b.key)).slice(0, 5);
  return { period, days, seconds, count, uniqueTracks: listened.length, topTracks };
}

/** Equal shares of explicitly selected preferences, not inferred listening genres. */
export function preferenceShares(favoriteGenres = []) {
  const genres = new Map();
  for (const genre of Array.isArray(favoriteGenres) ? favoriteGenres : []) {
    const id = typeof genre === 'string' ? genre : genre?.id;
    if (typeof id !== 'string' || !id.trim()) continue;
    genres.set(id, { id, name: typeof genre === 'string' ? genre : genre.name || id });
  }
  const values = [...genres.values()];
  return values.map((genre, i) => ({ ...genre, percentage: Math.floor(100 / values.length) + (i < 100 % values.length ? 1 : 0) }));
}

/**
 * «Забытые любимые»: треки, которые лежат в избранном, но не звучали ни разу
 * за окно хранения статистики — то есть как минимум 90 дней.
 *
 * Проигрывания берём из тех же дневных бакетов, что и §summarizeStats, поэтому
 * трек, сыгранный хотя бы раз внутри окна, из списка исчезает. Возвращаем
 * только метаданные из самого избранного: избранное — источник правды по составу.
 */
export function forgottenFavorites(likedTracks = [], stats = null, now = Date.now(), limit = 8) {
  const heard = new Set();
  for (const day of Object.values(normalizeStats(stats, now).days)) {
    for (const [key, entry] of Object.entries(day.tracks)) {
      if (entry.seconds > 0 || entry.count > 0) heard.add(key);
    }
  }
  const result = [];
  const seen = new Set();
  for (const track of Array.isArray(likedTracks) ? likedTracks : []) {
    if (!track || !validId(track.id)) continue;
    const key = `${track.source || 'unknown'}:${track.id}`;
    if (heard.has(key) || seen.has(key)) continue;
    seen.add(key);
    result.push(track);
    if (result.length >= limit) break;
  }
  return result;
}

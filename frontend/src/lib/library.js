// Чистые функции для истории, избранного, исключений и плейлистов (без React).

import { normalizeStats } from './listening-stats';

export const EMPTY = { history: [], likes: {}, dislikes: {}, bannedArtists: {}, playlists: [], following: {}, stats: { days: {} } };

export const normalize = (d) => ({
  history: Array.isArray(d?.history) ? d.history : [],
  likes: d?.likes && typeof d.likes === 'object' && !Array.isArray(d.likes) ? d.likes : {},
  dislikes: d?.dislikes && typeof d.dislikes === 'object' && !Array.isArray(d.dislikes) ? d.dislikes : {},
  playlists: Array.isArray(d?.playlists) ? d.playlists : [],
  following: normalizeFollowing(d?.following),
  bannedArtists: normalizeBannedArtists(d?.bannedArtists),
  stats: normalizeStats(d?.stats),
});

const artistId = (artist) => artist && typeof artist === 'object' ? artist.id : artist;
const validArtistId = (id) => (typeof id === 'string' && id.trim() !== '') || (typeof id === 'number' && Number.isFinite(id));

export function normalizeFollowing(following) {
  if (!following || typeof following !== 'object' || Array.isArray(following)) return {};
  return Object.fromEntries(Object.values(following)
    .filter((artist) => artist && validArtistId(artist.id) && typeof artist.name === 'string' && artist.name.trim())
    .map((artist) => [artist.id, { id: artist.id, name: artist.name.trim(), cover: typeof artist.cover === 'string' ? artist.cover : '', followedAt: Number.isFinite(artist.followedAt) ? artist.followedAt : 0 }]));
}

export function isFollowing(following, artist) {
  const id = artistId(artist);
  return validArtistId(id) && Object.hasOwn(following, id);
}

export function toggleFollow(following, artist, now = Date.now()) {
  if (!artist || !validArtistId(artist.id)) return following;
  const next = { ...following };
  if (isFollowing(following, artist)) delete next[artist.id];
  else {
    if (typeof artist.name !== 'string' || !artist.name.trim()) return following;
    Object.defineProperty(next, artist.id, { value: { id: artist.id, name: artist.name.trim(), cover: typeof artist.cover === 'string' ? artist.cover : '', followedAt: now }, enumerable: true, configurable: true, writable: true });
  }
  return next;
}

export const followedList = (following) => Object.values(following).sort((a, b) => b.followedAt - a.followedAt);

export const PROVIDER_NAMES = {
  youtube: 'YouTube Music',
  'public-vk': 'Публичный плейлист VK',

  spotify: 'Spotify',
  deezer: 'Deezer',

  custom: 'Мой плейлист',
};

export const trackKey = (t) => `${t.source || 'unknown'}:${t.id}`;

/** ID видео YouTube: сам трек (YouTube) или найденное соответствие (Spotify, Deezer) */
export const ytIdOf = (t) => (t.source === 'youtube' ? t.id : t.ytId || null);

// Храним только метаданные: ссылки на поток быстро протухают
export const slimTrack = (t) => ({
  id: t.id,
  source: t.source || 'unknown',
  title: t.title,
  artist: t.artist || '',
  album: t.album || '',
  cover: t.cover || '',
  duration: t.duration || 0,
  ...(t.ytId ? { ytId: t.ytId } : {}),
  ...(t.source === 'local' && typeof t.filePath === 'string' ? { filePath: t.filePath } : {}),
  ...(t.source === 'soundcloud' ? { soundcloudId: t.soundcloudId, permalinkUrl: t.permalinkUrl } : {}),
});

const newId = () => `pl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function newPlaylistObj({ title, provider = 'custom', key = null, url = null, cover = '', tracks = [] }) {
  const now = Date.now();
  return {
    id: newId(),
    title: String(title || '').trim() || 'Новый плейлист',
    provider,
    key,
    url,
    cover,
    renamed: false,
    createdAt: now,
    updatedAt: now,
    tracks: tracks.map(slimTrack),
  };
}

/** Добавляет импортированный плейлист или обновляет существующий с тем же key (сохраняя найденные ytId) */
export function upsertImported(playlists, imp) {
  const incoming = imp.tracks.map(slimTrack);
  const idx = imp.key ? playlists.findIndex((p) => p.key === imp.key) : -1;

  if (idx >= 0) {
    const old = playlists[idx];
    const known = new Map(old.tracks.map((t) => [trackKey(t), t]));
    const merged = incoming.map((t) => {
      const prev = known.get(trackKey(t));
      return prev?.ytId && !t.ytId ? { ...t, ytId: prev.ytId } : t;
    });
    const pl = {
      ...old,
      title: old.renamed ? old.title : imp.title || old.title,
      url: imp.url ?? old.url,
      cover: imp.cover || old.cover,
      tracks: merged,
      updatedAt: Date.now(),
    };
    return { playlists: playlists.map((p, i) => (i === idx ? pl : p)), playlist: pl };
  }

  const pl = newPlaylistObj(imp);
  return { playlists: [pl, ...playlists], playlist: pl };
}

export function addTrack(playlists, id, track) {
  const pl = playlists.find((p) => p.id === id);
  if (!pl) return { playlists, added: false };
  const key = trackKey(track);
  if (pl.tracks.some((t) => trackKey(t) === key)) return { playlists, added: false };
  const next = { ...pl, tracks: [...pl.tracks, slimTrack(track)], cover: pl.cover || track.cover || '', updatedAt: Date.now() };
  return { playlists: playlists.map((p) => (p.id === id ? next : p)), added: true };
}

export function removeTrack(playlists, id, track) {
  const key = trackKey(track);
  return playlists.map((p) =>
    p.id === id ? { ...p, tracks: p.tracks.filter((t) => trackKey(t) !== key), updatedAt: Date.now() } : p
  );
}

export const renamePlaylist = (playlists, id, title) =>
  playlists.map((p) => (p.id === id ? { ...p, title: String(title).trim() || p.title, renamed: true, updatedAt: Date.now() } : p));

export const deletePlaylist = (playlists, id) => playlists.filter((p) => p.id !== id);

/* ---------- избранное ---------- */
export function toggleLike(likes, track) {
  const key = trackKey(track);
  const next = { ...likes };
  if (next[key]) delete next[key];
  else next[key] = { ...slimTrack(track), likedAt: Date.now() };
  return next;
}

export const likedList = (likes) => Object.values(likes).sort((a, b) => (b.likedAt || 0) - (a.likedAt || 0));

/* ---------- исключения из рекомендаций ---------- */
export function toggleDislike(dislikes, track) {
  const key = trackKey(track);
  const next = { ...dislikes };
  if (next[key]) delete next[key];
  else next[key] = { ...slimTrack(track), dislikedAt: Date.now() };
  return next;
}

export const dislikedList = (dislikes) => Object.values(dislikes).sort((a, b) => (b.dislikedAt || 0) - (a.dislikedAt || 0));

/* ---------- история ---------- */
export const addHistory = (history, track, limit = 200) =>
  [slimTrack(track), ...history.filter((x) => trackKey(x) !== trackKey(track))].slice(0, limit);

/** Запоминает найденный ytId во всех местах, где трек встречается. Если менять нечего, возвращает тот же объект. */
export function applyYtId(state, key, ytId) {
  let changed = false;
  const patch = (t) => {
    if (trackKey(t) === key && t.ytId !== ytId) {
      changed = true;
      if (!ytId) {
        const { ytId: previousId, ...rest } = t;
        return rest;
      }
      return { ...t, ytId };
    }
    return t;
  };
  const history = state.history.map(patch);
  const likes = Object.fromEntries(Object.entries(state.likes).map(([k, t]) => [k, patch(t)]));
  const dislikes = Object.fromEntries(Object.entries(state.dislikes || {}).map(([k, t]) => [k, patch(t)]));
  const playlists = state.playlists.map((p) => {
    const tracks = p.tracks.map(patch);
    return tracks.some((t, i) => t !== p.tracks[i]) ? { ...p, tracks } : p;
  });
  const days = Object.fromEntries(Object.entries(state.stats?.days || {}).map(([date, day]) => {
    const tracks = Object.fromEntries(Object.entries(day.tracks).map(([k, entry]) => {
      const track = patch(entry.track);
      return [k, track === entry.track ? entry : { ...entry, track }];
    }));
    return [date, { ...day, tracks }];
  }));
  return changed ? { ...state, history, likes, dislikes, playlists, ...(state.stats ? { stats: { ...state.stats, days } } : {}) } : state;
}

/* ---------- персональные блокировки исполнителей ---------- */
const artistName = (name) => typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';

export function normalizeBannedArtists(bannedArtists) {
  if (!bannedArtists || typeof bannedArtists !== 'object' || Array.isArray(bannedArtists)) return {};
  return Object.fromEntries(Object.values(bannedArtists)
    .filter((entry) => entry && artistName(entry.name))
    .map((entry) => {
      const name = artistName(entry.name);
      return [name.toLowerCase(), { name, bannedAt: Number.isFinite(entry.bannedAt) ? entry.bannedAt : 0 }];
    }));
}

/** Match the entire artist credit, never substrings or individual collaborators. */
export function isArtistBanned(trackOrName, bannedArtists = {}) {
  const name = artistName(typeof trackOrName === 'string' ? trackOrName : trackOrName?.artist);
  return Boolean(name && bannedArtists && Object.hasOwn(bannedArtists, name.toLowerCase()));
}

export function toggleArtistBan(bannedArtists, rawName, now = Date.now()) {
  const name = artistName(rawName);
  if (!name) return bannedArtists;
  const key = name.toLowerCase();
  const next = { ...bannedArtists };
  if (Object.hasOwn(next, key)) delete next[key];
  else Object.defineProperty(next, key, { value: { name, bannedAt: now }, enumerable: true, configurable: true, writable: true });
  return next;
}

export const bannedArtistList = (bannedArtists) => Object.values(bannedArtists).sort((a, b) => b.bannedAt - a.bannedAt);

/* ---------- рекомендации ---------- */
const normalizedArtist = (artist) => String(artist || '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Только точное совпадение трека, видео или нормализованного имени исполнителя. */
export function blockedRecommendation(track, dislikes = {}) {
  if (!track) return false;
  const key = trackKey(track);
  const video = ytIdOf(track);
  const artist = normalizedArtist(track.artist);
  return Object.values(dislikes).some((disliked) =>
    trackKey(disliked) === key ||
    Boolean(video && ytIdOf(disliked) === video) ||
    Boolean(artist && normalizedArtist(disliked.artist) === artist)
  );
}
const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/** «Семена»: ID видео трёх последних прослушанных и двух случайных избранных треков */
export function pickSeeds(history, likes, shuffleFn = shuffle) {
  const recent = history.filter((t) => ytIdOf(t)).slice(0, 3);
  const recentIds = new Set(recent.map(ytIdOf));
  const liked = Object.values(likes).filter((t) => ytIdOf(t) && !recentIds.has(ytIdOf(t)));
  return [...new Set([...recent, ...shuffleFn(liked).slice(0, 2)].map(ytIdOf))];
}

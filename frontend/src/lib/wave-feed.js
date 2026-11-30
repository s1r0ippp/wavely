import { blockedRecommendation, isArtistBanned, trackKey, ytIdOf } from './library';

const MAX_TRACKS = 500;
const MAX_SEEN = 5000;
const MAX_REQUESTS = 4;
const RETRY_DELAY = 15000;
const videoId = (track) => ytIdOf(track) || '';
const validVideo = (value) => typeof value === 'string' && /^[\w-]{11}$/.test(value);
const identity = (track) => videoId(track) || trackKey(track);

/** A bounded, append-only radio window. Requests never replace its existing tracks. */
const shuffled = (list, random) => {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

export function createWaveFeed({ recommend, search, getPreferences, onChange, now = Date.now, random = Math.random }) {
  let tracks = [];
  let status = 'idle';
  let error = '';
  let pending = null;
  let revision = 0;
  let retryAt = 0;
  // Каждый запуск плеера начинает с другого места, поэтому волна не повторяется один в один.
  let seedOffset = Math.floor(random() * 1000);
  const seen = new Set();
  const snapshot = () => ({ tracks, status, error });
  const emit = () => onChange(snapshot());
  const remember = (track) => {
    seen.add(identity(track));
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
  };
  const eligible = (items, preferences) => {
    const names = new Set((preferences.followedArtists || []).map((artist) => artist.name.trim().toLocaleLowerCase()));
    const unique = new Set();
    return (Array.isArray(items) ? items : []).filter((track) => {
      if (!track || typeof track.title !== 'string' || !validVideo(videoId(track)) || blockedRecommendation(track, preferences.dislikes || {}) || isArtistBanned(track, preferences.bannedArtists)) return false;
      const key = identity(track);
      if (seen.has(key) || unique.has(key)) return false;
      unique.add(key);
      return true;
    }).sort((a, b) => Number(names.has(b.artist?.trim().toLocaleLowerCase())) - Number(names.has(a.artist?.trim().toLocaleLowerCase())));
  };
  function add(items, preferences) {
    const fresh = eligible(items, preferences);
    fresh.forEach(remember);
    tracks = [...tracks, ...fresh].slice(-MAX_TRACKS);
    return fresh;
  }
  function seedBatches(preferences) {
    // Only explicit likes and qualified listening history may steer the wave.
    // Queue items and an unqualified current track are not preference signals.
    const pool = [...new Set([
      ...shuffled(preferences.seeds || [], random),
      // Несколько случайных треков из более старой истории — для разнообразия.
      ...shuffled((preferences.extraSeeds || []).map(videoId), random).slice(0, 3),
    ].filter(validVideo))];
    if (!pool.length) return [];
    const start = seedOffset % pool.length;
    const rotated = [...pool.slice(start), ...pool.slice(0, start)];
    seedOffset += 4;
    const batches = [];
    for (let i = 0; i < rotated.length && batches.length < MAX_REQUESTS; i += 4) batches.push(rotated.slice(i, i + 4));
    return batches;
  }
  const controller = {
    snapshot,
    adopt(items) {
      revision += 1;
      pending = null;
      tracks = [];
      seen.clear();
      retryAt = 0;
      seedOffset = Math.floor(random() * 1000);
      add(items, getPreferences());
      status = tracks.length ? 'ready' : 'idle';
      error = '';
      emit();
    },
    load({ anchor, force = false } = {}) {
      if (pending) return pending;
      if (!force && now() < retryAt) return Promise.resolve([]);
      const request = revision;
      status = 'loading';
      error = '';
      // Defer the body so the in-flight promise exists before emit can trigger another load.
      const task = Promise.resolve().then(async () => {
        let failure = '';
        let fresh = [];
        const preferences = getPreferences();
        const batches = seedBatches(preferences);
        try {
          for (const seeds of batches) {
            try {
              const exclude = [...new Set([...seen, ...(preferences.recent || []).map(videoId)].filter(validVideo))].slice(-MAX_SEEN);
              const result = await recommend({ seeds, exclude });
              if (request !== revision) return [];
              if (!result?.ok) { failure = result?.error || 'Не удалось получить рекомендации.'; continue; }
              fresh = add(result.tracks, getPreferences());
              if (fresh.length) break;
            } catch (cause) { failure = cause?.message || 'Не удалось получить рекомендации.'; }
          }
          if (!batches.length && request === revision) {
            const genre = (preferences.genres || [])[0];
            const result = await search({ query: genre ? `${genre} music` : 'popular music' });
            if (request !== revision) return [];
            if (result?.ok) fresh = add(result.tracks, getPreferences());
            else failure = result?.error || 'Не удалось подобрать музыку.';
          }
          if (request !== revision) return [];
          status = fresh.length ? 'ready' : 'error';
          error = fresh.length ? '' : failure || 'Источник пока не вернул новые треки. Попробуйте ещё раз.';
          retryAt = fresh.length ? 0 : now() + RETRY_DELAY;
          return fresh;
        } catch (cause) {
          if (request === revision) {
            status = 'error';
            error = cause?.message || 'Не удалось продолжить волну. Проверьте соединение.';
            retryAt = now() + RETRY_DELAY;
          }
          return [];
        } finally {
          if (request === revision) { pending = null; emit(); }
        }
      });
      pending = task;
      emit();
      return task;
    },
    dispose() { revision += 1; pending = null; },
  };
  return controller;
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as L from '../lib/library';
import { recordListening as addListening } from '../lib/listening-stats';

export { trackKey, ytIdOf, pickSeeds, blockedRecommendation } from '../lib/library';

const { EMPTY, normalize } = L;

// Перенос данных из прежней версии (localStorage) при первом запуске
function readOldLocalStorage() {
  try {
    const history = JSON.parse(localStorage.getItem('wavely.history.v1')) ?? [];
    const oldLikes = JSON.parse(localStorage.getItem('wavely.likes.v1')) ?? {};
    const likes = {};
    Object.entries(oldLikes).forEach(([k, t], i) => {
      likes[k] = { ...t, likedAt: Date.now() - i };
    });
    return normalize({ history, likes });
  } catch {
    return EMPTY;
  }
}

/** История, избранное, исключения и плейлисты. Хранятся в userData/library.json. */
export default function useLibrary() {
  const [state, setState] = useState(EMPTY);
  const [ready, setReady] = useState(false);
  const ref = useRef(EMPTY); // всегда актуальное состояние для синхронных вычислений
  const dirty = useRef(false);

  const commit = useCallback((next) => {
    ref.current = next;
    dirty.current = true;
    setState(next);
  }, []);

  useEffect(() => {
    let alive = true;
    window.api.loadLibrary().then((res) => {
      if (!alive) return;
      const data = res?.data ? normalize(res.data) : readOldLocalStorage();
      ref.current = data;
      if (!res?.data) dirty.current = true; // запишем файл (в том числе перенесённые данные)
      setState(data);
      setReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Сохранение с задержкой и при закрытии окна
  useEffect(() => {
    if (!ready || !dirty.current) return;
    const t = setTimeout(() => {
      window.api.saveLibrary(ref.current);
      dirty.current = false;
    }, 400);
    return () => clearTimeout(t);
  }, [state, ready]);

  useEffect(() => {
    const flush = () => {
      if (dirty.current) {
        window.api.saveLibrarySync(ref.current);
        dirty.current = false;
      }
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('wavely:flush-library', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('wavely:flush-library', flush);
    };
  }, []);

  const addToHistory = useCallback(
    (t) => commit({ ...ref.current, history: L.addHistory(ref.current.history, t) }),
    [commit]
  );
  const clearHistory = useCallback(
    () => commit({ ...ref.current, history: [] }),
    [commit]
  );
  const toggleLike = useCallback(
    (t) => {
      const dislikes = { ...ref.current.dislikes };
      delete dislikes[L.trackKey(t)];
      commit({ ...ref.current, likes: L.toggleLike(ref.current.likes, t), dislikes });
    },
    [commit]
  );
  const toggleDislike = useCallback(
    (t) => {
      const likes = { ...ref.current.likes };
      delete likes[L.trackKey(t)];
      commit({ ...ref.current, dislikes: L.toggleDislike(ref.current.dislikes, t), likes });
    },
    [commit]
  );

  const createPlaylist = useCallback(
    (opts) => {
      const pl = L.newPlaylistObj(opts);
      commit({ ...ref.current, playlists: [pl, ...ref.current.playlists] });
      return pl;
    },
    [commit]
  );
  const upsertImported = useCallback(
    (imp) => {
      const r = L.upsertImported(ref.current.playlists, imp);
      commit({ ...ref.current, playlists: r.playlists });
      return r.playlist;
    },
    [commit]
  );
  const addToPlaylist = useCallback(
    (id, t) => {
      const r = L.addTrack(ref.current.playlists, id, t);
      if (r.added) commit({ ...ref.current, playlists: r.playlists });
      return r.added;
    },
    [commit]
  );
  const removeFromPlaylist = useCallback(
    (id, t) => commit({ ...ref.current, playlists: L.removeTrack(ref.current.playlists, id, t) }),
    [commit]
  );
  const renamePlaylist = useCallback(
    (id, title) => commit({ ...ref.current, playlists: L.renamePlaylist(ref.current.playlists, id, title) }),
    [commit]
  );
  const deletePlaylist = useCallback(
    (id) => commit({ ...ref.current, playlists: L.deletePlaylist(ref.current.playlists, id) }),
    [commit]
  );
  /**
   * Сохраняет разобранные метаданные треков в выделенный плейлист.
   * Слияние и запись в library.json делает главный процесс; здесь только синхронизируем состояние.
   */
  const importTracks = useCallback(
    async (payload) => {
      // Сначала сбрасываем несохранённые правки на диск, чтобы главный процесс работал с актуальным файлом
      if (dirty.current) {
        dirty.current = false;
        await window.api.saveLibrary(ref.current);
      }
      const res = await window.api.importTracks(payload);
      if (!res?.ok) throw new Error(res?.error || 'Не удалось сохранить треки');

      // Подменяем только этот плейлист: правки, сделанные за время запроса, не теряются
      const { playlist } = res;
      const list = ref.current.playlists;
      commit({
        ...ref.current,
        playlists: list.some((p) => p.id === playlist.id)
          ? list.map((p) => (p.id === playlist.id ? playlist : p))
          : [playlist, ...list],
      });
      return res;
    },
    [commit]
  );
  const setYtId = useCallback(
    (key, ytId) => {
      const next = L.applyYtId(ref.current, key, ytId);
      if (next !== ref.current) commit(next);
    },
    [commit]
  );

  const toggleFollow = useCallback((artist) => {
    if (!ready) return;
    const following = L.toggleFollow(ref.current.following, artist);
    if (following !== ref.current.following) commit({ ...ref.current, following });
  }, [commit, ready]);
  // Call with listened-time deltas; countPlay is true once per playback at >=20 seconds.
  const recordListening = useCallback((track, seconds, options) => {
    if (!ready) return;
    const stats = addListening(ref.current.stats, track, seconds, options);
    if (stats !== ref.current.stats) commit({ ...ref.current, stats });
  }, [commit, ready]);
  const toggleArtistBan = useCallback((name) => {
    if (!ready) return;
    const bannedArtists = L.toggleArtistBan(ref.current.bannedArtists, name);
    if (bannedArtists !== ref.current.bannedArtists) commit({ ...ref.current, bannedArtists });
  }, [commit, ready]);
  const isArtistBanned = useCallback((trackOrName) => L.isArtistBanned(trackOrName, ref.current.bannedArtists), []);
  const bannedArtistList = useMemo(() => L.bannedArtistList(state.bannedArtists), [state.bannedArtists]);
  const followedArtists = useMemo(() => L.followedList(state.following), [state.following]);
  const isFollowing = useCallback((artist) => L.isFollowing(state.following, artist), [state.following]);

  const likedTracks = useMemo(() => L.likedList(state.likes), [state.likes]);
  const likedKeys = useMemo(() => new Set(Object.keys(state.likes)), [state.likes]);
  const isLiked = useCallback((t) => Boolean(t && state.likes[L.trackKey(t)]), [state.likes]);
  const dislikedTracks = useMemo(() => L.dislikedList(state.dislikes), [state.dislikes]);
  const dislikedKeys = useMemo(() => new Set(Object.keys(state.dislikes)), [state.dislikes]);
  const isDisliked = useCallback((t) => Boolean(t && state.dislikes[L.trackKey(t)]), [state.dislikes]);

  return {
    ready,
    history: state.history,
    likes: state.likes,
    dislikes: state.dislikes,
    bannedArtists: state.bannedArtists,
    bannedArtistList,
    isArtistBanned,
    toggleArtistBan,
    playlists: state.playlists,
    following: state.following,
    stats: state.stats,
    followedArtists,
    isFollowing,
    toggleFollow,
    recordListening,
    likedTracks,
    likedKeys,
    isLiked,
    dislikedTracks,
    dislikedKeys,
    isDisliked,
    addToHistory,
    clearHistory,
    toggleLike,
    toggleDislike,
    createPlaylist,
    upsertImported,
    addToPlaylist,
    removeFromPlaylist,
    renamePlaylist,
    deletePlaylist,
    importTracks,
    setYtId,
  };
}

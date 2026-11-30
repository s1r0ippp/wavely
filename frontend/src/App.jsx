import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Backdrop from './components/Backdrop';
import { artistCredits } from './lib/artists';
import BrowserSettings from './components/BrowserSettings';
import WelcomeScreen, { WELCOME_KEY, GENRES_KEY } from './components/WelcomeScreen';
import AppearanceSettings from './components/AppearanceSettings';
import { decodePlaylist, downloadPlaylist } from './lib/playlist-share';
import UpdateSettings from './components/UpdateSettings';
import CacheSettings from './components/CacheSettings';
import DownloadCenter from './components/DownloadCenter';
import HotkeySettings from './components/HotkeySettings';
import SoundSettings from './components/SoundSettings';
import PresenceSettings from './components/PresenceSettings';
import ErrorBoundary from './components/ErrorBoundary';
import LocalFilesSettings from './components/LocalFilesSettings';
import usePresenceSync from './hooks/usePresenceSync';
import useMediaSession from './hooks/useMediaSession';
import useSleepTimer from './hooks/useSleepTimer';
import useGenreEq from './hooks/useGenreEq';
import useSpectralAuto from './hooks/useSpectralAuto';
import useTrackFade from './hooks/useTrackFade';
import useLoudness, { prepareTrackLoudness } from './hooks/useLoudness';
import { readFx, subscribeFx, fxActive } from './lib/audio-fx';
import TrackVersions from './components/TrackVersions';
import SimilarTracks from './components/SimilarTracks';
import QueuePage from './components/QueuePage';
import { readPlaybackSession, savePlaybackSession } from './lib/playback-session';
import { isAudioAlreadyPlaying, isCurrentAudioRequest, prefetchTrack, LOAD_TIMEOUT_MS, RESOLVE_TIMEOUT_MS } from './lib/playback-load';

import useAudioAnalyser from './hooks/useAudioAnalyser';
import WaveVisualizer from './components/WaveVisualizer';
import EnvironmentEffects from './components/EnvironmentEffects';
import { readHotkeys } from './lib/hotkeys';
import './components/settings-design.css';
import useGlobalShortcuts from './hooks/useGlobalShortcuts';
import { setPageActivity } from './lib/page-activity';
import useWaveFeed from './hooks/useWaveFeed';
import { applyAppearance, readAppearance, SIDEBAR_ITEMS, subscribeAppearance, THEMES } from './lib/appearance';

import CommandPalette from './components/CommandPalette';
import ContentDialog from './components/ContentDialog';
import BannedArtistsSettings from './components/BannedArtistsSettings';
import SearchPage from './components/SearchPage';
import ArtistPage from './components/ArtistPage';
import GenrePage from './components/GenrePage';
import StatsPage from './components/StatsPage';
import FollowedArtistsPage from './components/FollowedArtistsPage';
import Cover from './components/Cover';
import FullscreenPlayer from './components/FullscreenPlayer';
import HomePage from './components/HomePage';
import {
  IconClock,
  IconClose,
  IconDownload,
  IconEdit,
  IconHeart,
  IconHome,
  IconLibrary,
  IconLink,
  IconMoon,
  IconPalette,
  IconPause,
  IconPlay,
  IconPlaylistAdd,
  IconMiniPlayer,
  IconNext,
  IconPrev,
  IconQueue,
  IconRefresh,
  IconRepeat,
  IconSearch,
  IconSettings,
  IconShuffle,
  IconSpinner,
  IconSpeed,
  IconStats,
  IconTrash,
  IconUser,
  IconWave,
} from './components/Icons';
import LibraryPage from './components/LibraryPage';

import NameDialog from './components/NameDialog';
import PlayerBar from './components/PlayerBar';
import PlaylistPicker from './components/PlaylistPicker';
import Sidebar from './components/Sidebar';
import TrackList from './components/TrackList';
import TrackMenu from './components/TrackMenu';
import WindowControls from './components/WindowControls';
import useAudio, { PLAYBACK_RATES, formatRate } from './hooks/useAudio';
import useQualifiedListening from './hooks/useQualifiedListening';
import useArtworkPalette from './hooks/useArtworkPalette';
import useLibrary, { pickSeeds, trackKey } from './hooks/useLibrary';
import { plural } from './lib/format';
import { PROVIDER_NAMES, blockedRecommendation } from './lib/library';

const EMPTY_TRACK = { title: 'Ничего не играет', artist: 'Выберите трек', cover: '' };

// Иконки боковых разделов для палитры: id из SIDEBAR_ITEMS → контурная иконка.
const SECTION_ICONS = {
  home: IconHome,
  search: IconSearch,
  library: IconLibrary,
  following: IconUser,
  stats: IconStats,
  foryou: IconWave,
  import: IconDownload,
  history: IconClock,
  queue: IconQueue,
  settings: IconSettings,
};

function miniPlayerColors() {
  const style = getComputedStyle(document.documentElement);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const tokens = { background: 'panel', text: 'text', muted: 'muted', accent: 'accent', border: 'border', onAccent: 'on-accent' };
  return Object.fromEntries(Object.entries(tokens).map(([key, token]) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = style.getPropertyValue(`--appearance-${token}`).trim() || '#141724';
    context.fillRect(0, 0, 1, 1);
    const rgb = context.getImageData(0, 0, 1, 1).data;
    return [key, `#${[...rgb].slice(0, 3).map((value) => value.toString(16).padStart(2, '0')).join('')}`];
  }));
}



const MAX_AUTO_SKIPS = 4; // сколько треков подряд пропускаем автоматически, потом останавливаемся
const isSupportedImportUrl = (value) => {
  try {
    const { protocol, hostname } = new URL(value);
    return ['http:', 'https:'].includes(protocol) &&
      /(^|\.)(youtube\.com|youtu\.be|vk\.ru|vk\.com|spotify\.com|spotify\.link|deezer\.com|deezer\.page\.link)$/.test(hostname);
  } catch {
    return false;
  }
};

/** Индекс следующего трека, который ещё не падал (или -1). Учитывает перемешивание и повтор. */
function pickPlayable(list, from, { shuffle, repeat }, failed) {
  const ok = (j) => !failed.has(trackKey(list[j]));
  if (shuffle) {
    const pool = list.map((_, j) => j).filter((j) => j !== from && ok(j));
    return pool.length ? pool[Math.floor(Math.random() * pool.length)] : -1;
  }
  for (let j = from + 1; j < list.length; j++) if (ok(j)) return j;
  if (repeat === 'all') for (let j = 0; j < from; j++) if (ok(j)) return j;
  return -1;
}
const ghostBtn =
  'glass flex h-9 items-center gap-2 rounded-xl px-3 text-sm text-white/70 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-50';

export default function App() {
  const audio = useAudio();
  const { audioRef, isPlaying, isLoading, setIsLoading, currentTime, stop } = audio;
  const [appearance, setAppearance] = useState(readAppearance);
  const [hotkeys, setHotkeys] = useState(readHotkeys);
  const [miniPlayerVisible, setMiniPlayerVisible] = useState(false);
  const [fx, setFx] = useState(readFx);
  useEffect(() => subscribeFx(setFx), []);
  const { analyser, resume: resumeAnalyser } = useAudioAnalyser(audioRef, appearance.layout.visualizer || miniPlayerVisible || fx.dynamic, fxActive(fx), audio.epoch);
  const volumeRef = useRef(audio.volume);
  volumeRef.current = audio.volume;
  const sleep = useSleepTimer({ audioRef, getVolume: useCallback(() => volumeRef.current ** 3, []) });
  useEffect(() => subscribeAppearance(setAppearance), []);
  useEffect(() => window.api?.miniPlayer?.onVisibility?.(setMiniPlayerVisible), []);

  useEffect(() => {
    const refresh = () => setHotkeys(readHotkeys());
    window.addEventListener('wavely:hotkeys-change', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('wavely:hotkeys-change', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);
  const library = useLibrary();
  const { history: storedHistory, likes: storedLikes, playlists: storedPlaylists, likedTracks: storedLikedTracks, likedKeys, isLiked, setYtId } = library;
  const history = useMemo(() => storedHistory.filter((t) => !library.isArtistBanned(t)), [storedHistory, library.bannedArtists]);
  const likes = useMemo(() => Object.fromEntries(Object.entries(storedLikes).filter(([, t]) => !library.isArtistBanned(t))), [storedLikes, library.bannedArtists]);
  const likedTracks = useMemo(() => storedLikedTracks.filter((t) => !library.isArtistBanned(t)), [storedLikedTracks, library.bannedArtists]);
  const playlists = useMemo(() => storedPlaylists.map((p) => ({ ...p, tracks: p.tracks.filter((t) => !library.isArtistBanned(t)) })), [storedPlaylists, library.bannedArtists]);

  const [welcomeOpen, setWelcomeOpen] = useState(() => {
    try { return localStorage.getItem(WELCOME_KEY) !== 'done'; } catch { return true; }
  });
  const [favoriteGenres, setFavoriteGenres] = useState(() => {
    try { const value = JSON.parse(localStorage.getItem(GENRES_KEY)); return Array.isArray(value) ? value.filter((g) => typeof g === 'string') : []; } catch { return []; }
  });
  const [page, setPage] = useState('home'); // home | library | playlist | settings

  const [versionTrack, setVersionTrack] = useState(null);
  const [similarTrack, setSimilarTrack] = useState(null);
  const [preloadJob, setPreloadJob] = useState(null);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const shareInput = useRef(null);
  const [settingsTab, setSettingsTab] = useState('appearance');
  const [genre, setGenre] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [url, setUrl] = useState('');
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [panel, setPanel] = useState(null); // search | queue | history
  const [searchQuery, setSearchQuery] = useState('');
  const [searchRevision, setSearchRevision] = useState(0);
  const [selectedArtist, setSelectedArtist] = useState(null);
  const [selectedGenre, setSelectedGenre] = useState(null);
  const [filter, setFilter] = useState('');
  const [groupByArtist, setGroupByArtist] = useState(false);

  // view: что открыто на экране. queue: что играет.
  //   transient: временный список (поиск, подборка), playlist: сохранённый плейлист, liked: любимые треки
  const [view, setView] = useState({ kind: 'transient', title: '', tracks: [], meta: null });
  const [queue, setQueue] = useState([]);
  const [index, setIndex] = useState(-1);

  const [home, setHome] = useState({ status: 'idle', sections: [], error: '' });
  const [waveQueue, setWaveQueue] = useState(false);
  const queueStateRef = useRef(null);
  const waveLoadMoreRef = useRef(null);
  const waveListEnd = useRef(null);
  const waveEpoch = useRef(0);
  const playbackIntent = useRef(0);

  const [lrc, setLrc] = useState(undefined);
  const [lyricsStatus, setLyricsStatus] = useState('idle'); // idle | loading | found | missing
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState('off'); // off | all | one
  const [lyricsOpen, setLyricsOpen] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [menu, setMenu] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [importProgress, setImportProgress] = useState(null);
  const [importLog, setImportLog] = useState([]);
  const importLogRef = useRef(null);
  useEffect(() => window.api?.onImportProgress?.((p) => {
    setImportProgress({ stage: p.stage, found: p.found, total: p.total });
    if (p.log) setImportLog((lines) => [...lines.slice(-299), p.log]);
  }), []);
  useEffect(() => { if (importLogRef.current) importLogRef.current.scrollTop = importLogRef.current.scrollHeight; }, [importLog]);
  const [picker, setPicker] = useState(null); // меню «в какой плейлист добавить»: { track, rect }
  const [paletteOpen, setPaletteOpen] = useState(false);

  const reqRef = useRef(0);
  const trackIdRef = useRef(null);
  const recordedRef = useRef(null);
  const inputRef = useRef(null);
  const prefetchedRef = useRef(new Map());
  const flashTimer = useRef(null);
  const failRef = useRef(null); // обработчик сбоя текущего запроса (зовут события <audio> и таймер)
  const watchdogRef = useRef(null);
  const activeLoadRef = useRef(null);
  const failuresRef = useRef(0); // сколько треков подряд не загрузилось
  const failedKeysRef = useRef(new Set()); // треки, которые уже упали в этой серии
  const playRef = useRef(null); // актуальный playTrack (для авто-перехода из обработчика сбоя)
  const optsRef = useRef({});
  optsRef.current = { shuffle, repeat };
  useEffect(() => {
    if (audio.backend === 'rust') audioRef.current.loop = repeat === 'one';
  }, [audio.backend, audioRef, repeat]);
  const crossfadeRef = useRef(0);
  crossfadeRef.current = fx.crossfade;
  const fadeRef = useRef(0);
  fadeRef.current = fx.fade;
  // Пока следующий трек готовится поверх текущего, старый доигрывает в тишину
  // и не должен своим концом запускать ещё один переход.
  const overlapRef = useRef(false);
  queueStateRef.current = { queue, index, wave: waveQueue };

  const track = queue[index] ?? EMPTY_TRACK;
  useGenreEq(track, view.kind === 'transient' ? view.title : '', fx.dynamic);
  useSpectralAuto(analyser, fx.dynamic, track.id, isPlaying);
  useTrackFade(audioRef, fx.fade, audio.epoch);
  useArtworkPalette(track.cover, appearance.theme);
  const hasTrack = index >= 0;
  useLoudness(audioRef, hasTrack ? trackKey(track) : null, fx.normalize, audio.epoch);
  trackIdRef.current = hasTrack ? trackKey(track) : null;
  const currentKey = hasTrack ? trackKey(track) : null;

  const flash = useCallback((msg, ms = 3000) => {
    setNotice(msg);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setNotice(''), ms);
  }, []);
  useEffect(() => {
    if (window.api?.runtime !== 'tauri') return;
    const onError = (event) => flash(event.detail, 10000);
    window.addEventListener('wavely:backend-error', onError);
    return () => window.removeEventListener('wavely:backend-error', onError);
  }, [flash]);

  /* ---------- защита от зависания загрузки ---------- */
  // Если трек не начал играть за LOAD_TIMEOUT_MS, считаем загрузку проваленной
  const disarmWatchdog = useCallback(() => {
    clearTimeout(watchdogRef.current);
    watchdogRef.current = null;
  }, []);
  const armWatchdog = useCallback((request) => {
    if (!request || request !== activeLoadRef.current || request.id !== reqRef.current || request.started) return;
    disarmWatchdog();
    const timer = setTimeout(() => {
      if (watchdogRef.current !== timer) return;
      if (!isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, request.element, request.trackId)) return;
      const element = request.element;
      if (isAudioAlreadyPlaying(element)) {
        disarmWatchdog();
        setIsLoading(false);
        return;
      }
      failRef.current?.('нет ответа от источника', request);
    }, request.element ? LOAD_TIMEOUT_MS : typeof window !== 'undefined' && window.api?.runtime === 'tauri' ? 180000 : RESOLVE_TIMEOUT_MS);
    watchdogRef.current = timer;
  }, [disarmWatchdog, setIsLoading]);
  useEffect(() => () => {
    reqRef.current += 1;
    activeLoadRef.current?.cleanup?.();
    activeLoadRef.current = null;
    failRef.current = null;
    disarmWatchdog();
    clearTimeout(flashTimer.current);
  }, [disarmWatchdog]);

  /* ---------- воспроизведение ---------- */
  const playTrack = useCallback(
    async (i, list = queue, { auto = false, retry = false, prepareOnly = false, position = 0, wave = false } = {}) => {
      const t = list[i];
      if (!t) return;
      if (library.isArtistBanned(t)) { flash('Исполнитель заблокирован. Разблокировать можно в настройках.'); return; }
      if (!wave) waveEpoch.current += 1;
      disarmWatchdog();
      activeLoadRef.current?.cleanup?.();
      const reqId = ++reqRef.current; // защита от быстрых переключений
      const request = { id: reqId, trackId: trackKey(t), element: null, url: null };
      activeLoadRef.current = request;
      if (!retry) {
        // Новый выбор или естественный переход начинает чистую серию неудач.
        failuresRef.current = 0;
        failedKeysRef.current.clear();
      }
      recordedRef.current = null;
      // С кроссфейдом прошлый трек продолжает звучать, пока грузится новый:
      // готовим свободный элемент заранее, а звучащий гасим уже в момент старта.
      const canTransition = auto && !prepareOnly && !retry && crossfadeRef.current > 0;
      const nativeTransition = canTransition && audio.backend === 'rust' && audio.prepareTransition?.(crossfadeRef.current);
      const overlap = auto && !prepareOnly && !retry && crossfadeRef.current > 0 && audio.backend !== 'rust' ? audio.prepareSpare() : null;
      overlapRef.current = Boolean(overlap || nativeTransition);
      if (!overlap && !nativeTransition) stop(); // прошлый трек замолкает сразу, а не после загрузки нового
      queueStateRef.current = { queue: list, index: i, wave };
      setWaveQueue(wave);
      setQueue(list);
      setIndex(i);
      setLrc(undefined);
      setError('');
      setIsLoading(true);
      armWatchdog(request);

      // Ручной выбор при ошибке останавливаем; при автоматическом продолжении
      // ищем следующий рабочий трек, сохраняя защиту от серии неудач.
      const fail = (reason, sourceRequest = request) => {
        if (sourceRequest !== activeLoadRef.current || reqId !== reqRef.current || trackKey(t) !== sourceRequest.trackId) return;
        if (sourceRequest.element && ((sourceRequest.element !== audioRef.current && sourceRequest.element !== overlap) || sourceRequest.element.src !== sourceRequest.url)) return;
        if (isAudioAlreadyPlaying(sourceRequest.element)) {
          sourceRequest.started = true;
          disarmWatchdog();
          setIsLoading(false);
          return;
        }
        reqRef.current += 1; // поздние ответы этого запроса больше не нужны
        sourceRequest.cleanup?.();
        activeLoadRef.current = null;
        disarmWatchdog();
        overlapRef.current = false;
        stop();
        setIsLoading(false);
        failedKeysRef.current.add(trackKey(t));
        failuresRef.current += 1;

        const exhausted = failuresRef.current >= MAX_AUTO_SKIPS;
        const live = queueStateRef.current;
        const liveList = live?.wave === wave ? live.queue : list;
        const liveIndex = live?.wave === wave ? live.index : i;
        const n = !auto || exhausted || prepareOnly ? -1 : pickPlayable(liveList, liveIndex, wave ? { shuffle: false, repeat: 'off' } : optsRef.current, failedKeysRef.current);
        if (n >= 0) {
          flash(`«${t.title}» не загрузился, включаю следующий`, 4000);
          playRef.current(n, liveList, { auto: true, retry: true, wave });
          return;
        }
        if (auto && !exhausted && !prepareOnly && wave) {
          const failureRequest = reqRef.current;
          const intent = playbackIntent.current;
          waveLoadMoreRef.current?.({ anchor: t }).then(() => {
            const state = queueStateRef.current;
            if (failureRequest !== reqRef.current || intent !== playbackIntent.current || !state?.wave) return;
            const next = pickPlayable(state.queue, state.index, { shuffle: false, repeat: 'off' }, failedKeysRef.current);
            if (next >= 0) playRef.current(next, state.queue, { auto: true, retry: true, wave: true });
            else setError('Не удалось продолжить волну. Загрузите ещё треки или повторите позже.');
          });
          return;
        }
        setLyricsStatus('missing');
        setError(
          exhausted
            ? `Подряд не загрузилось ${MAX_AUTO_SKIPS} ${plural(MAX_AUTO_SKIPS, ['трек', 'трека', 'треков'])}. Проверьте интернет или выберите трек вручную.`
            : `Не удалось загрузить «${t.title}»${reason ? ` (${reason})` : ''}. Выберите другой трек.`
        );
        failuresRef.current = 0;
      };
      failRef.current = fail;

      // Ищем текст: кэш, затем LRCLIB
      setLyricsStatus('loading');
      window.api
        .findLyrics(t)
        .then((r) => {
          if (reqId !== reqRef.current) return;
          if (r?.lrc) {
            setLrc(r.lrc);
            setLyricsStatus('found');
          } else {
            setLyricsStatus('missing');
          }
        })
        .catch(() => {
          if (reqId === reqRef.current) setLyricsStatus('missing');
        });

      let res;
      try {
        res = await window.api.getStreamUrl(t);
      } catch (e) {
        res = { ok: false, error: String(e?.message || e) };
      }
      if (reqId !== reqRef.current) return;
      if (library.isArtistBanned(t)) { stop(); setIsLoading(false); disarmWatchdog(); return; }
      if (!res?.ok && ['YOUTUBE_AUTH_REQUIRED', 'YOUTUBE_COOKIE_ERROR'].includes(res?.code)) {
        reqRef.current += 1;
        activeLoadRef.current = null;
        overlapRef.current = false;
        disarmWatchdog();
        stop();
        setIsLoading(false);
        setLyricsStatus('missing');
        setError(res.error);
        return;
      }
      if (!res?.ok) return fail(res?.error || 'не удалось получить поток');
      const streamUrl = res.url;
      // Запоминаем найденное на YouTube соответствие для треков Spotify/Deezer
      if (res.ytId && t.source !== 'youtube') setYtId(trackKey(t), res.ytId);

      const a = overlap || audioRef.current;
      try {
        await resumeAnalyser();
      } catch (e) {
        return fail(`ошибка подготовки аудио: ${e?.message || e}`);
      }
      if (reqId !== reqRef.current || activeLoadRef.current !== request) return;
      a.src = streamUrl;
      prepareTrackLoudness(a, trackKey(t), readFx().normalize);
      request.element = a;
      request.url = a.src; // HTMLMediaElement нормализует относительные URL.
      armWatchdog(request); // Отдельный срок для старта после разрешения URL.
      if (audio.backend === 'rust' && position > 0) a.currentTime = position;
      if (position > 0) {
        const restorePosition = () => {
          if (!isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, a, request.trackId)) return;
          a.currentTime = Number.isFinite(a.duration) ? Math.min(position, Math.max(0, a.duration - 0.1)) : position;
        };
        a.addEventListener('loadedmetadata', restorePosition, { once: true });
        request.cleanup = () => a.removeEventListener('loadedmetadata', restorePosition);
      }
      if (prepareOnly) {
        a.preload = 'auto';
        a.load();
        disarmWatchdog();
        setIsLoading(false);
        return;
      }
      try {
        await a.play();
      } catch (e) {
        if (reqId !== reqRef.current || e?.name === 'AbortError') return; // трек успели сменить
        console.error(e);
        fail(`ошибка воспроизведения: ${e?.name || 'неизвестно'}`);
        return;
      }
      // Трек зазвучал: теперь можно отдавать ему место, а старый плавно уводить.
      // Если включён покадровый фейд, нарастание делает он — не дублируем.
      if (!isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, a, request.trackId)) return;
      request.started = true;
      // loadedmetadata may still be pending when play() resolves; keep its
      // one-shot position listener until metadata, replacement, or unmount.
      disarmWatchdog();
      setIsLoading(false);
      failuresRef.current = 0;
      if (overlap) audio.commitCrossfade(crossfadeRef.current, { fadeIn: !(fadeRef.current > 0) });
      overlapRef.current = false;
    },
    [queue, setIsLoading, audioRef, audio, stop, setYtId, flash, armWatchdog, disarmWatchdog, library.isArtistBanned]
  );
  playRef.current = playTrack;

  useEffect(() => {
    const state = queueStateRef.current;
    if (!queue.some((t) => library.isArtistBanned(t))) return;
    const currentBanned = library.isArtistBanned(queue[index]);
    const list = queue.filter((t) => !library.isArtistBanned(t));
    const retainedIndex = currentBanned ? -1 : list.findIndex((t) => trackKey(t) === trackKey(queue[index] || {}));
    if (currentBanned) {
      reqRef.current += 1;
      activeLoadRef.current?.cleanup?.();
      activeLoadRef.current = null;
      disarmWatchdog();
      stop();
    }
    queueStateRef.current = { queue: list, index: retainedIndex, wave: state?.wave ?? waveQueue };
    setQueue(list);
    setIndex(retainedIndex);
  }, [library.bannedArtists, queue, index, library.isArtistBanned, disarmWatchdog, stop, waveQueue]);

  const nextIndex = useCallback(() => {
    if (!queue.length) return -1;
    if (waveQueue) {
      const remaining = queue.length - index - 1;
      return remaining > 0 ? index + 1 + (shuffle ? Math.floor(Math.random() * remaining) : 0) : -1;
    }
    if (shuffle && queue.length > 1) {
      let r;
      do r = Math.floor(Math.random() * queue.length);
      while (r === index);
      return r;
    }
    if (index + 1 < queue.length) return index + 1;
    return repeat === 'all' ? 0 : -1;
  }, [queue, index, shuffle, repeat, waveQueue]);

  const next = useCallback(async ({ auto = false } = {}) => {
    const n = nextIndex();
    if (n >= 0) { playTrack(n, queue, { auto, wave: waveQueue }); return; }
    if (!waveQueue) return;
    const request = reqRef.current;
    const key = currentKey;
    const intent = playbackIntent.current;
    await waveLoadMoreRef.current?.({ anchor: track });
    const state = queueStateRef.current;
    if (request !== reqRef.current || intent !== playbackIntent.current || !state?.wave || trackKey(state.queue[state.index] || {}) !== key) return;
    if (state.index + 1 < state.queue.length) playRef.current(state.index + 1, state.queue, { auto, wave: true });
  }, [nextIndex, playTrack, waveQueue, currentKey, track, queue]);

  // Кроссфейд на естественном переходе: следующий трек надо запустить ещё до того,
  // как текущий кончится, иначе перекрывать будет нечего — элемент уже остановлен.
  const crossfadeStartedRef = useRef(null);
  useEffect(() => {
    if (audio.backend === 'rust' && !audio.prepareTransition) return;
    const seconds = fx.crossfade;
    if (!seconds || !isPlaying || repeat === 'one' || !(audio.duration > 0)) return;
    if (overlapRef.current || crossfadeStartedRef.current === currentKey) return;
    const left = audio.duration - currentTime;
    // Вернулись назад (перемотка) — переход снова возможен.
    if (left > seconds) { if (crossfadeStartedRef.current === currentKey) crossfadeStartedRef.current = null; return; }
    if (left <= 0) return;
    crossfadeStartedRef.current = currentKey;
    next({ auto: true });
  }, [audio.backend, fx.crossfade, isPlaying, repeat, audio.duration, currentTime, currentKey, next]);

  const prev = useCallback(() => {
    if (currentTime > 3 || index <= 0) audio.seek(0);
    else playTrack(index - 1, queue, { wave: waveQueue });
  }, [currentTime, index, audio, playTrack, queue, waveQueue]);

  // Играть список и показать его как временный (подборки, рекомендации)
  const playList = useCallback(
    (tracks, i, title) => {
      setView({ kind: 'transient', title, tracks, meta: null });
      setFilter('');
      playTrack(i, tracks, { wave: false });
    },
    [playTrack]
  );

  /* ---------- открытие списков ---------- */
  const openPlaylist = (id) => {
    setView({ kind: 'playlist', playlistId: id });
    setFilter('');
    setPage('playlist');
  };
  const openLiked = () => {
    setView({ kind: 'liked' });
    setFilter('');
    setPage('playlist');
  };

  const seeds = useMemo(() => {
    const followed = new Set(library.followedArtists.map((artist) => artist.name.trim().toLocaleLowerCase()));
    const allowedHistory = history.filter((item) => !blockedRecommendation(item, library.dislikes)).sort((a, b) =>
      Number(followed.has(b.artist?.trim().toLocaleLowerCase())) - Number(followed.has(a.artist?.trim().toLocaleLowerCase())));
    return pickSeeds(allowedHistory, Object.fromEntries(Object.entries(likes).filter(([, item]) => !blockedRecommendation(item, library.dislikes))));
  }, [history, likes, library.dislikes, library.followedArtists]);
  const radio = useWaveFeed({ seeds, extraSeeds: history.slice(3, 60), recent: history.slice(0, 100), dislikes: library.dislikes, bannedArtists: library.bannedArtists, followedArtists: library.followedArtists, genres: favoriteGenres });
  const loadWaveMore = useCallback(async (options) => {
    const epoch = waveEpoch.current;
    const additions = (await radio.load(options)).filter((t) => !library.isArtistBanned(t));
    const state = queueStateRef.current;
    if (epoch !== waveEpoch.current || !state?.wave || !additions.length) return additions;
    const identity = (item) => item.source === 'youtube' ? item.id : item.ytId || trackKey(item);
    const ids = new Set(state.queue.map(identity));
    const fresh = additions.filter((item) => !ids.has(identity(item)));
    if (!fresh.length) return additions;
    const drop = Math.min(Math.max(0, state.queue.length + fresh.length - 500), Math.max(0, state.index - 30));
    const list = [...state.queue.slice(drop), ...fresh].slice(0, 500);
    queueStateRef.current = { queue: list, index: state.index - drop, wave: true };
    setQueue(list);
    if (drop) setIndex(state.index - drop);
    return additions;
  }, [radio.load, library.isArtistBanned]);
  waveLoadMoreRef.current = loadWaveMore;
  // Сбрасывает волну; новая подборка загрузится автоматически (радио снова в состоянии «idle»).
  const refreshWave = useCallback(() => {
    if (radio.status === 'loading') return;
    radio.adopt([]);
    flash('Собираем новую волну…', 2500);
  }, [radio]);
  useEffect(() => {
    if (welcomeOpen || !library.ready || radio.status !== 'idle') return;
    loadWaveMore();
  }, [welcomeOpen, library.ready, radio.status, loadWaveMore]);
  useEffect(() => {
    if (!waveQueue || !isPlaying || queue.length - index > 8 || radio.status === 'loading') return;
    if (radio.status === 'error') {
      const timer = setTimeout(() => loadWaveMore({ anchor: track }), 15500);
      return () => clearTimeout(timer);
    }
    loadWaveMore({ anchor: track });
  }, [waveQueue, isPlaying, queue, index, radio.status, track, loadWaveMore]);
  useEffect(() => {
    const node = waveListEnd.current;
    if (page !== 'playlist' || view.kind !== 'wave' || !node || radio.status !== 'ready' || radio.tracks.length >= 500) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) loadWaveMore({ anchor: track });
    }, { root: node.closest('main'), rootMargin: '300px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [page, view.kind, radio.status, radio.tracks.length, track, loadWaveMore]);

  const currentPlaylist = view.kind === 'playlist' ? playlists.find((p) => p.id === view.playlistId) : null;
  const viewTracks =
    view.kind === 'wave' ? radio.tracks : view.kind === 'liked' ? likedTracks : view.kind === 'playlist' ? currentPlaylist?.tracks ?? [] : view.tracks;
  const viewTitle = view.kind === 'wave' ? 'Моя волна' : view.kind === 'liked' ? 'Любимые треки' : currentPlaylist ? currentPlaylist.title : view.title;

  /* ---------- импорт по ссылке или запросу ---------- */
  const openSearch = (query = '') => {
    setSearchQuery(query);
    setSearchRevision((value) => value + 1);
    setPanel(null);
    setError('');
    setPage('search');
  };
  const openArtist = (artist) => {
    setSelectedArtist(typeof artist === 'string' ? { name: artist } : artist);
    setPanel(null);
    setLyricsOpen(false);
    setPage('artist');
  };
  const openGenre = (genre) => {
    setSelectedGenre(genre);
    setPanel(null);
    setError('');
    setPage('genre');
  };
  const handleImport = async (input = url) => {
    const link = input.trim();
    if (/^https?:\/\//i.test(link) && !isSupportedImportUrl(link)) {
      setError('Поддерживаются ссылки YouTube / YouTube Music, Spotify, Deezer и публичные плейлисты VK.');
      return;
    }
    setIsLoading(true);
    setError('');
    setNotice('');
    setImportLog([]);
    setImportProgress(/^https?:\/\//i.test(link) ? { stage: 'loading', found: 0, total: 0 } : null);
    let res;
    try {
      res = /^https?:\/\//i.test(link) ? await window.api.importPlaylist(link, 'youtube') : await window.api.searchMusic({ query: link });
    } catch (e) {
      res = { ok: false, error: String(e?.message || e) };
    }
    setImportProgress(null);
    if (!(res?.ok && res.tracks.length)) {
      setError(res?.error || 'Ничего не найдено');
      setIsLoading(false);
      return;
    }
    if (res.warning) flash(res.warning, 8000);
    setFilter('');
    if (!/^https?:\/\//i.test(link)) {
      openSearch(link);
      setIsLoading(false);
      return;
    }
    setPanel(null);
    setPage('playlist');

    if (res.key) {
      // Плейлист по ссылке автоматически попадает в «Плейлисты» (повторный импорт обновляет его)
      const pl = library.upsertImported({
        key: res.key,
        title: res.title,
        provider: res.provider,
        url: link,
        cover: res.cover,
        tracks: res.tracks,
      });
      setView({ kind: 'playlist', playlistId: pl.id });
      playTrack(0, pl.tracks, { wave: false });
    } else {
      setView({ kind: 'transient', title: res.title, tracks: res.tracks, meta: null });
      playTrack(0, res.tracks, { wave: false });
    }
  };

  const openCollection = async (card) => {
    setError('');
    setIsLoading(true);
    let res;
    try {
      res = await window.api.openCollection(card);
    } catch (e) {
      res = { ok: false, error: String(e?.message || e) };
    }
    setIsLoading(false);
    if (!res?.ok) {
      setError(res?.error || 'Не удалось открыть');
      return;
    }
    const saved = res.key ? playlists.find((p) => p.key === res.key) : null;
    if (saved) setView({ kind: 'playlist', playlistId: saved.id });
    else setView({ kind: 'transient', title: res.title, tracks: res.tracks, meta: { key: res.key, provider: res.provider, url: null } });
    setFilter('');
    setPage('playlist');
  };

  const refreshCurrent = async () => {
    if (!currentPlaylist?.url || refreshing) return;
    if (!isSupportedImportUrl(currentPlaylist.url)) {
      setError('Обновление доступно только по ссылкам YouTube / YouTube Music, Spotify и Deezer. Сохранённые треки остаются в библиотеке.');
      return;
    }
    setRefreshing(true);
    setError('');
    let res;
    try {
      res = await window.api.importPlaylist(currentPlaylist.url, 'youtube');
    } catch (e) {
      res = { ok: false, error: String(e?.message || e) };
    }
    setRefreshing(false);
    if (res?.ok && res.tracks.length) {
      library.upsertImported({
        key: currentPlaylist.key,
        title: res.title,
        provider: res.provider,
        url: currentPlaylist.url,
        cover: res.cover,
        tracks: res.tracks,
      });
      flash(res.warning || 'Плейлист обновлён', res.warning ? 8000 : 3000);
    } else {
      setError(res?.error || 'Не удалось обновить плейлист');
    }
  };

  const deleteCurrent = () => {
    if (!currentPlaylist) return;
    if (!window.confirm(`Удалить плейлист «${currentPlaylist.title}»? Треки останутся в источнике.`)) return;
    library.deletePlaylist(currentPlaylist.id);
    setPage('library');
  };

  const submitDialog = (name) => {
    const d = dialog;
    setDialog(null);
    if (d.type === 'new') {
      openPlaylist(library.createPlaylist({ title: name }).id);
    } else if (d.type === 'addNew') {
      const pl = library.createPlaylist({ title: name, tracks: [d.track] });
      flash(`Добавлено в «${pl.title}»`);
    } else if (d.type === 'rename') {
      library.renamePlaylist(d.id, name);
    } else if (d.type === 'save') {
      const meta = view.meta || {};
      const args = {
        title: name,
        provider: meta.provider || viewTracks[0]?.source || 'custom',
        key: meta.key || null,
        url: meta.url || null,
        cover: viewTracks[0]?.cover || '',
        tracks: viewTracks,
      };
      const pl = args.key ? library.upsertImported(args) : library.createPlaylist(args);
      setView({ kind: 'playlist', playlistId: pl.id });
      flash(`Сохранено в «${pl.title}»`);
    }
  };

  const handleNavigate = (id) => {
    if (id === 'import') {
      setPanel(null);
      setPage('settings');
      setSettingsTab('import');
      return;
    }
    if (id === 'foryou') {
      setPanel(null);
      setPage('playlist');
      setView({ kind: 'wave', title: 'Моя волна' });
      setFilter('');
      return;
    }

    if (id === 'search') { openSearch(searchQuery); return; }
    if (['queue', 'history'].includes(id)) setPanel(id);
    else { setPanel(null); setPage(id); }
  };

  /* ---------- главная и рекомендации ---------- */
  const loadHome = useCallback(async () => {
    setHome((h) => ({ ...h, status: 'loading', error: '' }));
    const res = await window.api.getHome();
    if (res?.ok) setHome({ status: 'ready', sections: res.sections, error: '' });
    else setHome({ status: 'error', sections: [], error: res?.error || 'неизвестная ошибка' });
  }, []);

  useEffect(() => {
    if (page === 'home' && home.status === 'idle') loadHome();
  }, [page, home.status, loadHome]);


  useGlobalShortcuts({
    hotkeys, audio, track, repeat, appearance, next, prev, togglePlayback,
    toggleRepeat: () => setRepeat((value) => value === 'off' ? 'one' : value === 'one' ? 'all' : 'off'),
    toggleLike: () => {
      if (!hasTrack) return;
      const wasLiked = isLiked(track);
      library.toggleLike(track);
      flash(wasLiked ? 'Убрано из любимых' : 'Добавлено в любимые');
    },
  });

  const statsSession = useRef({ request: -1, listened: 0, counted: false });
  useEffect(() => {
    if (!isPlaying || !hasTrack) return;
    if (statsSession.current.request !== reqRef.current)
      statsSession.current = { request: reqRef.current, listened: 0, counted: false };
    const session = statsSession.current;
    let last = performance.now();
    let pendingSeconds = 0;
    const flush = () => {
      const now = performance.now();
      const delta = Math.max(0, Math.min(2, (now - last) / 1000));
      last = now;
      pendingSeconds += delta;
      session.listened += delta;
      const countPlay = !session.counted && session.listened >= 20;
      if (countPlay || pendingSeconds >= 15) {
        library.recordListening(track, pendingSeconds, { countPlay });
        pendingSeconds = 0;
        if (countPlay) session.counted = true;
      }
    };
    const timer = setInterval(flush, 1000);
    return () => {
      clearInterval(timer);
      flush();
      if (pendingSeconds > 0) library.recordListening(track, pendingSeconds);
    };
  }, [isPlaying, hasTrack, trackIdRef.current, library.recordListening]);

  // Трек попадает в историю после 20 секунд прослушивания
  useQualifiedListening(audioRef, hasTrack ? trackKey(track) : null, audio.epoch,
    () => {
      const key = trackKey(track);
      if (recordedRef.current === key) return;
      recordedRef.current = key;
      library.addToHistory(track);
    },
    (element) => {
      const request = activeLoadRef.current;
      return request?.trackId === trackKey(track) && request.element === element && request.url === element.src;
    });

  /* ---------- ускорение старта: готовим следующий трек заранее ---------- */
  const prefetch = useCallback((t) => {
    if (t) prefetchTrack(prefetchedRef.current, trackKey(t), t, (next) => window.api.prefetchStream(next));
  }, []);
  useEffect(() => {
    if (!isPlaying || currentTime < 1 || shuffle || repeat === 'one') return;
    const nt = queue[index + 1];
    if (!nt) return;
    prefetch(nt);
  }, [isPlaying, currentTime, queue, index, shuffle, repeat, prefetch]);

  useEffect(() => {
    if (!isPlaying || shuffle || repeat === 'one' || !audio.duration || !audio.buffered.some(([start, end]) => start <= currentTime && end >= audio.duration - 0.5)) return;
    const ahead = queue[index + 2];
    if (!ahead) return;
    prefetch(ahead);
  }, [isPlaying, shuffle, repeat, audio.duration, audio.buffered, currentTime, queue, index, prefetch]);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try { const res = await window.api.preloadStatus(); if (alive && res.ok) setPreloadJob(res.job); } catch {}
    };
    poll();
    const timer = setInterval(poll, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const importShared = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('Файл больше 2 МБ');
      const data = decodePlaylist(await file.text());
      const pl = library.createPlaylist(data);
      openPlaylist(pl.id);
      flash('Плейлист добавлен из файла');
    } catch (e) { setError(String(e.message || e)); }
  };

  // Hover is not playback intent: prefetch-stream downloads the whole track.
  const prefetchSoon = useCallback(() => {}, []);

  /* ---------- текст ---------- */
  const handleLrcFile = async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      setLrc(await file.text());
      setLyricsStatus('found');
    }
    e.target.value = '';
  };

  const handleTranscribe = async () => {
    if (!hasTrack || transcribing) return;
    const key = trackKey(track);
    setTranscribing(true);
    setError('');
    let res;
    try {
      res = await window.api.transcribeTrack(track);
    } catch (e) {
      res = { ok: false, error: String(e?.message || e) };
    }
    setTranscribing(false);
    if (trackIdRef.current !== key) return; // трек успели сменить, результат сохранён в кэше
    if (res?.ok) {
      setLrc(res.lrc);
      setLyricsStatus('found');
    } else setError(res?.error || 'Не удалось распознать текст');
  };

  /* ---------- события аудио и клавиатура ---------- */
  useEffect(() => {
    const elements = audio.slots.map((ref) => ref.current).filter(Boolean);
    if (!elements.length) return undefined;
    // Слушаем оба элемента: события затухающего при кроссфейде не должны
    // переключать трек или трогать состояние звучащего.
    const isActive = (event) => event.currentTarget === audioRef.current;
    const names = { 2: 'сеть', 3: 'декодирование', 4: 'источник не поддерживается' };
    const onEnded = (event) => { if (!isActive(event) || overlapRef.current) return; if (sleep.consumeTrackEnd()) return; next({ auto: true }); };
    const onWaiting = (event) => {
      const request = activeLoadRef.current;
      if (isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, event.currentTarget, trackIdRef.current) && !event.currentTarget.paused) armWatchdog(request);
    };
    const onReady = (event) => {
      const request = activeLoadRef.current;
      if (request?.started && isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, event.currentTarget, trackIdRef.current)) disarmWatchdog();
    };
    const onPlaying = (event) => {
      const request = activeLoadRef.current;
      if (!isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, event.currentTarget, trackIdRef.current)) return;
      request.started = true;
      disarmWatchdog();
      setIsLoading(false);
      failuresRef.current = 0; // трек заиграл: серия неудач закончилась
    };
    const onError = (event) => {
      if (!isActive(event)) return;
      const request = activeLoadRef.current;
      if (!isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, event.currentTarget, trackIdRef.current)) return;
      const err = event.currentTarget.error;
      if (!err || err.code === 1) return; // смена src штатно прерывает предыдущую загрузку
      if (isAudioAlreadyPlaying(event.currentTarget)) {
        request.started = true;
        disarmWatchdog();
        setIsLoading(false);
        return;
      }
      failRef.current?.(`ошибка аудио: ${names[err.code] || 'неизвестно'}`, request);
    };
    const onStalled = (event) => {
      const request = activeLoadRef.current;
      if (!isCurrentAudioRequest(request, activeLoadRef.current, reqRef.current, event.currentTarget, trackIdRef.current)) return;
      if (isAudioAlreadyPlaying(event.currentTarget)) return;
      armWatchdog(request);
    };
    // abort — штатное следствие смены src, а не ошибка загрузки.
    // Настоящее зависание незапущенного запроса обнаружит его watchdog.
    elements.forEach((element) => {
      element.addEventListener('ended', onEnded);
      element.addEventListener('waiting', onWaiting);
      element.addEventListener('canplay', onReady);
      element.addEventListener('playing', onPlaying);
      element.addEventListener('error', onError);
      element.addEventListener('stalled', onStalled);

    });
    return () => {
      elements.forEach((element) => {
        element.removeEventListener('ended', onEnded);
        element.removeEventListener('waiting', onWaiting);
        element.removeEventListener('canplay', onReady);
        element.removeEventListener('playing', onPlaying);
        element.removeEventListener('error', onError);
        element.removeEventListener('stalled', onStalled);

      });
    };
  }, [next, repeat, index, playTrack, audioRef, audio.slots, audio.epoch, armWatchdog, disarmWatchdog, sleep.consumeTrackEnd]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      // Палитра перехватывает Esc сама (dialog onCancel), иначе один Esc
      // закрывал бы заодно тексты песни, меню и диалоги.
      if (paletteOpen) return;
      setLyricsOpen(false);
      setMenu(null);
      setPicker(null);
      setDialog(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen]);

  // Ctrl+K из любого места, в том числе из полей ввода: поэтому живёт отдельно
  // от useGlobalShortcuts (тот намеренно пропускает INPUT/TEXTAREA).
  // Смотрим на e.code — в русской раскладке e.key на этой клавише «л».
  useEffect(() => {
    const onKey = (e) => {
      if (e.repeat || e.code !== 'KeyK' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      setPaletteOpen((value) => !value);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const startWave = async ({ prepareOnly = false } = {}) => {
    const request = reqRef.current;
    const intent = playbackIntent.current;
    setIsLoading(true);
    setError('');
    try {
      let tracks = radio.tracks;
      if (!tracks.length) tracks = await loadWaveMore({ force: true });
      if (request !== reqRef.current || intent !== playbackIntent.current) return;
      if (!tracks.length) throw new Error('Пока не удалось подобрать музыку. Проверьте соединение и повторите.');
      tracks = [...tracks];
      if (!prepareOnly) {
        setPage('playlist');
        setView({ kind: 'wave', title: 'Моя волна' });
      }
      await playTrack(0, tracks, { prepareOnly, wave: true });
    } catch (e) { setError(e.message); setIsLoading(false); }
  };
  const waveStarted = useRef(false);
  useEffect(() => {
    if (welcomeOpen || !library.ready || hasTrack || waveStarted.current) return;
    waveStarted.current = true;
    const requestBeforeRestore = reqRef.current;
    Promise.resolve(readPlaybackSession()).then((saved) => {
      // A manual selection while storage is loading must win over restoration.
      if (reqRef.current !== requestBeforeRestore) return;
      if (saved) {
        if (saved.wave) radio.adopt(saved.queue);
        playTrack(saved.index, saved.queue, { prepareOnly: true, position: saved.position, wave: saved.wave });
      } else startWave({ prepareOnly: true });
    }).catch((error) => setError(String(error?.message || error)));
  }, [welcomeOpen, library.ready, hasTrack]);

  const sessionSnapshot = useRef(null);
  sessionSnapshot.current = { queue, index, wave: waveQueue };
  useEffect(() => {
    const flush = () => {
      const state = sessionSnapshot.current;
      if (state) savePlaybackSession(state.queue, state.index, audioRef.current?.currentTime || 0, { wave: state.wave });
    };
    const timer = setInterval(flush, 5000);
    // При кроссфейде звучащим становится другой элемент: подписка должна переехать вместе с ним.
    const element = audioRef.current;
    element?.addEventListener('pause', flush);
    window.addEventListener('beforeunload', flush);
    window.addEventListener('wavely:flush-library', flush);
    return () => {
      clearInterval(timer);
      element?.removeEventListener('pause', flush);
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('wavely:flush-library', flush);
      flush();
    };
  }, [audioRef, audio.epoch]);

  const enqueue = (track, next = false) => {
    if (library.isArtistBanned(track)) { flash('Исполнитель заблокирован'); return; }
    if (waveQueue && queue.length >= 500 && index <= 0) {
      flash('В очереди уже 500 треков. Удалите один или дождитесь следующего.');
      return;
    }
    const drop = waveQueue && queue.length >= 500 ? 1 : 0;
    const list = queue.slice(drop);
    const nextIndex = index - drop;
    list.splice(next && nextIndex >= 0 ? nextIndex + 1 : list.length, 0, track);
    if (waveQueue) queueStateRef.current = { queue: list, index: nextIndex, wave: true };
    setQueue(list);
    if (drop) setIndex(nextIndex);
    flash(next ? 'Трек будет следующим' : 'Добавлено в очередь');
  };
  const moveQueued = (from, to) => {
    if (to < 0 || to >= queue.length) return;
    const list = [...queue];
    const [item] = list.splice(from, 1);
    list.splice(to, 0, item);
    const nextIndex = index === from ? to : from < index && to >= index ? index - 1 : from > index && to <= index ? index + 1 : index;
    if (waveQueue) queueStateRef.current = { queue: list, index: nextIndex, wave: true };
    setQueue(list);
    setIndex(nextIndex);
  };
  const removeQueued = (i) => {
    if (i === index) return;
    const list = queue.filter((_, j) => j !== i);
    const nextIndex = i < index ? index - 1 : index;
    if (waveQueue) queueStateRef.current = { queue: list, index: nextIndex, wave: true };
    setQueue(list);
    if (i < index) setIndex(nextIndex);
  };


  function togglePlayback() {
    playbackIntent.current += 1;
    if (!hasTrack) {
      startWave();
      return;
    }
    audio.toggle();
  }

  useEffect(() => window.api?.onWindowActivity?.(setPageActivity), []);
  // Медиа-кнопки Windows: обработчики стабильны, актуальные функции берём из ref.
  const mediaRef = useRef({});
  mediaRef.current = { togglePlayback, next, prev, audio, isPlaying };
  useMediaSession({
    track, hasTrack, isPlaying, duration: audio.duration, currentTime: audio.currentTime,
    onPlay: useCallback(() => { if (!mediaRef.current.isPlaying) mediaRef.current.togglePlayback(); }, []),
    onPause: useCallback(() => { if (mediaRef.current.isPlaying) mediaRef.current.togglePlayback(); }, []),
    onNext: useCallback(() => mediaRef.current.next(), []),
    onPrevious: useCallback(() => mediaRef.current.prev(), []),
    onSeek: useCallback((time) => mediaRef.current.audio.seek(time), []),
  });
  usePresenceSync({
    track, hasTrack, isPlaying, duration: audio.duration,
    instance: reqRef.current, isLoading, audioRef,
    getPosition: useCallback(() => audioRef.current?.currentTime ?? 0, [audioRef]),
  });
  const miniActionsRef = useRef({});
  useEffect(() => {
    const unsubscribe = window.api?.miniPlayer?.onCommand?.((command) => {
      if (command.action === 'toggle') togglePlayback();
      if (command.action === 'next') next();
      if (command.action === 'previous') prev();
      if (command.action === 'like') miniActionsRef.current.like?.();
      if (command.action === 'dislike') miniActionsRef.current.dislike?.();
      if (command.action === 'volume') audio.setVolume(Math.max(0, Math.min(1, command.value)));
      if (command.action === 'seek') audio.seek(Math.max(0, Math.min(audio.duration || command.value, command.value)));
    });
    return () => unsubscribe?.();
  }, [togglePlayback, next, prev, audio]);

  useEffect(() => {
    window.api?.miniPlayer?.update?.({
      title: track.title, artist: track.artist, cover: track.cover,
      currentTime: audio.currentTime, duration: audio.duration,
      volume: audio.muted ? 0 : audio.volume, repeat,
      isPlaying, isLoading, hasTrack, colors: miniPlayerColors(),
      liked: hasTrack && isLiked(track), disliked: hasTrack && library.isDisliked(track),
    });
  }, [track, audio.currentTime, audio.duration, audio.volume, audio.muted, repeat, isPlaying, isLoading, hasTrack, appearance, isLiked, library.isDisliked]);

  useEffect(() => {
    if (!miniPlayerVisible || !analyser || !isPlaying) return undefined;
    const data = new Uint8Array(analyser.frequencyBinCount);
    const bands = new Uint8Array(24);
    const timer = setInterval(() => {
      analyser.getByteFrequencyData(data);
      const usable = Math.floor(data.length * 0.75);
      for (let i = 0; i < 24; i += 1) {
        const from = Math.floor(usable * (i / 24) ** 1.4);
        const to = Math.max(from + 1, Math.floor(usable * ((i + 1) / 24) ** 1.4));
        let sum = 0;
        for (let j = from; j < to; j += 1) sum += data[j];
        bands[i] = Math.min(255, (sum / (to - from)) * 1.25);
      }
      window.api?.miniPlayer?.sendLevels?.(bands);
    }, 33);
    return () => clearInterval(timer);
  }, [miniPlayerVisible, analyser, isPlaying]);

  const player = {
    ...audio,
    toggle: togglePlayback,
    shuffle,
    repeat,
    next,
    prev,
    toggleShuffle: () => setShuffle((v) => !v),
    toggleRepeat: () => setRepeat((v) => v === 'off' ? 'one' : v === 'one' ? 'all' : 'off'),
  };

  /* ---------- данные для списка ---------- */
  const visibleItems = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return viewTracks
      .map((t, i) => ({ track: t, i }))
      .filter(({ track: t }) => !f || `${t.title} ${t.artist}`.toLowerCase().includes(f));
  }, [viewTracks, filter]);

  const localArtists = useMemo(() => [...new Set([
    ...history, ...likedTracks, ...playlists.flatMap((p) => p.tracks || []), ...viewTracks,
  ].map((t) => t.artist?.trim()).filter(Boolean))], [history, likedTracks, playlists, viewTracks]);

  const artistCards = useMemo(() => {
    const found = new Map();
    const tracks = [...history, ...likedTracks, ...playlists.flatMap((p) => p.tracks || []),
      ...home.sections.flatMap((s) => s.items.filter((c) => c.kind === 'track').map((c) => c.track))];
    for (const t of tracks) {
      if (blockedRecommendation(t, library.dislikes)) continue;
      for (const artist of artistCredits(t)) {
        const key = artist.name.toLocaleLowerCase();
        if (!found.has(key)) found.set(key, { ...artist, cover: artist.cover || t.cover });
      }
    }
    return [...found.values()];
  }, [history, likedTracks, playlists, home.sections, library.dislikes]);

  const searchGenre = (value) => {
    setGenre(value);
    const query = `${value} music`;
    setUrl(query);
    handleImport(query);
  };

  const recommended = radio;
  const filteredHome = useMemo(() => ({ ...home, sections: home.sections.map((section) => ({
    ...section, items: section.items.filter((card) => card.kind !== 'track' || (!blockedRecommendation(card.track, library.dislikes) && !library.isArtistBanned(card.track))),
  })).filter((section) => section.items.length) }), [home, library.dislikes, library.bannedArtists]);

  /* ---------- палитра команд (Ctrl+K) ---------- */
  // Обработчики берём через ref: они пересоздаются каждый рендер, а список записей
  // должен зависеть только от данных, иначе useMemo бесполезен.
  const paletteRef = useRef({});
  paletteRef.current = { playList, togglePlayback, next, prev, refreshWave, handleNavigate, openSearch, openArtist, openPlaylist, openLiked, sleep, setShuffle, setRepeat, setRate: audio.setRate, setPage, setSettingsTab };

  const paletteEntries = useMemo(() => {
    // now() читает ref в момент срабатывания, поэтому записи не хранят ссылки на
    // обработчики из устаревшего рендера.
    const now = () => paletteRef.current;
    const list = [];
    // icon — контурная иконка слева; group — заголовок блока (App не задаёт цветов).
    const add = (id, title, hint, group, keywords, run, extra = {}) => list.push({ id, title, hint, group, keywords, run, ...extra });

    add('play-pause', isPlaying ? 'Пауза' : 'Воспроизведение', '', 'Управление', ['play', 'pause', 'плей', 'пауза', 'играть', 'стоп', 'toggle'], () => now().togglePlayback(), { icon: isPlaying ? IconPause : IconPlay });
    add('next', 'Следующий трек', '', 'Управление', ['next', 'skip', 'вперед', 'следующий'], () => now().next(), { icon: IconNext });
    add('prev', 'Предыдущий трек', '', 'Управление', ['prev', 'previous', 'back', 'назад', 'предыдущий'], () => now().prev(), { icon: IconPrev });
    add('shuffle', 'Перемешать', '', 'Управление', ['shuffle', 'random', 'перемешать', 'случайно', 'шафл'], () => now().setShuffle((value) => !value), {
      icon: IconShuffle,
      keepOpen: true,
      badge: { text: shuffle ? 'вкл' : 'выкл', active: shuffle },
    });
    add('repeat', 'Повтор', '', 'Управление', ['repeat', 'loop', 'повтор', 'цикл'], () => now().setRepeat((value) => value === 'off' ? 'one' : value === 'one' ? 'all' : 'off'), {
      icon: IconRepeat,
      keepOpen: true,
      badge: { text: repeat === 'off' ? 'выкл' : repeat === 'one' ? 'один трек' : 'все', active: repeat !== 'off' },
    });
    add('wave-refresh', 'Собрать волну заново', '', 'Управление', ['wave', 'radio', 'волна', 'радио', 'обновить'], () => now().refreshWave(), { icon: IconWave });
    add('liked', 'Любимые треки', '', 'Управление', ['liked', 'favorites', 'любимые', 'избранное', 'сердечко'], () => now().openLiked(), { icon: IconHeart });

    // Скорость — тоже подменю: шесть ступеней не должны растягивать общий список.
    add('speed', 'Скорость воспроизведения', '', 'Скорость', ['speed', 'rate', 'темп', 'скорость', 'быстрее', 'медленнее'], () => {}, {
      icon: IconSpeed, submenu: 'speed', badge: { text: formatRate(audio.rate ?? 1), active: (audio.rate ?? 1) !== 1 },
    });
    for (const value of PLAYBACK_RATES) {
      add(`speed-${value}`, formatRate(value), '', 'Скорость', ['speed', 'rate', 'темп', 'скорость', String(value)], () => now().setRate(value), {
        icon: IconSpeed, parent: 'speed', hint: value === (audio.rate ?? 1) ? 'сейчас' : '',
      });
    }

    // Таймер сна — один пункт с подменю вместо шести строк в общем списке.
    const timerHint = sleep.timer ? (sleep.timer.mode === 'track' ? 'в конце трека' : 'запущен') : 'выкл';
    add('sleep', 'Таймер сна', '', 'Таймер сна', ['sleep', 'timer', 'сон', 'таймер'], () => {}, {
      icon: IconMoon, submenu: 'sleep', badge: { text: timerHint, active: Boolean(sleep.timer) },
    });
    const timerTitle = sleep.timer ? (sleep.timer.mode === 'track' ? 'Сейчас: в конце трека' : 'Сейчас: по времени') : null;
    for (const minutes of [15, 30, 45, 60, 90]) {
      add(`sleep-${minutes}`, `${minutes} мин`, '', 'Таймер сна', ['sleep', 'timer', 'сон', 'таймер', String(minutes)], () => now().sleep.startMinutes(minutes), {
        icon: IconClock, parent: 'sleep', hint: timerTitle || '',
      });
    }
    add('sleep-track', 'В конце трека', '', 'Таймер сна', ['sleep', 'timer', 'сон', 'таймер', 'конец'], () => now().sleep.startAfterTrack(), { icon: IconClock, parent: 'sleep' });
    if (sleep.timer) add('sleep-cancel', 'Отключить таймер сна', '', 'Таймер сна', ['sleep', 'cancel', 'сон', 'таймер', 'отключить'], () => now().sleep.cancel(), { icon: IconClose, parent: 'sleep' });

    // Разделы — у каждого своя иконка, чтобы блок читался без заголовка.
    for (const item of SIDEBAR_ITEMS) {
      add(`section-${item.id}`, item.label, '', 'Навигация', [item.id, 'раздел', 'перейти'], () => now().handleNavigate(item.id), { icon: SECTION_ICONS[item.id] || IconHome });
    }

    const tabs = [
      ['updates', 'Обновления'], ['import', 'Импорт библиотеки'], ['appearance', 'Внешний вид'],
      ['sound', 'Звук'], ['local', 'Мои файлы'], ['services', 'Сервисы'],
      ['hotkeys', 'Горячие клавиши'], ['advanced', 'Дополнительно'],
    ];
    for (const [tab, title] of tabs) {
      add(`settings-${tab}`, `Настройки · ${title}`, '', 'Настройки', ['settings', 'настройки', tab], () => {
        now().setPage('settings');
        now().setSettingsTab(tab);
      }, { icon: IconSettings });
    }

    for (const theme of THEMES) {
      add(`theme-${theme.id}`, `Тема · ${theme.label}`, '', 'Темы', ['theme', 'тема', 'оформление', theme.id], () => {
        applyAppearance({ ...readAppearance(), theme: theme.id });
      }, { icon: IconPalette });
    }

    const seen = new Set();
    for (const name of localArtists) {
      const key = name.toLocaleLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      add(`artist-${key}`, name, 'Исполнитель', 'Исполнители', ['artist', 'исполнитель', 'группа'], () => now().openArtist(name), { icon: IconUser });
    }

    for (const playlist of playlists) {
      const count = playlist.tracks?.length || 0;
      add(`playlist-${playlist.id}`, playlist.title, `${count} ${plural(count, ['трек', 'трека', 'треков'])}`, 'Плейлисты', ['playlist', 'плейлист', 'список'], () => now().openPlaylist(playlist.id), { icon: IconLibrary });
    }

    // Треки: каждый помнит свой список, чтобы очередь осталась связной.
    const trackEntries = [];
    const pushTracks = (tracks, title) => {
      tracks.forEach((item, i) => {
        const key = trackKey(item);
        if (seen.has(key)) return;
        seen.add(key);
        trackEntries.push({
          id: `track-${key}`,
          title: item.title,
          hint: item.artist,
          group: 'Треки',
          icon: IconPlay,
          keywords: ['track', 'трек', 'песня', title],
          run: () => now().playList(tracks, i, title),
        });
      });
    };
    pushTracks(history, 'История');
    pushTracks(likedTracks, 'Любимые треки');
    if (viewTracks.length) pushTracks(viewTracks, viewTitle || 'Список');

    // Треки идут последними и с ограничением: история бывает на 200 записей,
    // а ранг всё равно отбрасывает лишнее при вводе.
    return [...list, ...trackEntries.slice(0, 200)];
  }, [history, likedTracks, viewTracks, viewTitle, localArtists, playlists, shuffle, repeat, sleep.timer, isPlaying, audio.rate]);

  // Команды-переключатели (перемешать, повтор) помечены keepOpen: палитра
  // остаётся открытой, чтобы было видно, как сменился бейдж состояния.
  const runPaletteEntry = (entry) => {
    if (!entry.keepOpen) setPaletteOpen(false);
    entry.run();
  };

  const { failedItems, workingItems } = useMemo(() => {
    const results = new Map((preloadJob?.results || []).map((item) => [item.key, item]));
    return {
      failedItems: visibleItems.filter(({ track }) => results.get(trackKey(track))?.status === 'failed'),
      workingItems: visibleItems.filter(({ track }) => results.get(trackKey(track))?.status !== 'failed'),
    };
  }, [preloadJob, visibleItems]);
  const onViewPlay = useCallback((i) => playTrack(i, viewTracks, { wave: view.kind === 'wave' }), [playTrack, viewTracks, view.kind]);
  const onTrackMore = useCallback((e, track) => setMenu({ x: e.clientX, y: e.clientY, track }), []);

  const totalSec = useMemo(() => viewTracks.reduce((s, t) => s + (t.duration || 0), 0), [viewTracks]);
  const likedNow = hasTrack && isLiked(track);
  // Сердечко открывает меню: в «Любимые» и/или в нужные плейлисты
  const onLike = (e) => {
    if (!hasTrack || !e?.currentTarget) return;
    const r = e.currentTarget.getBoundingClientRect();
    setPicker({ track, rect: { left: r.left, top: r.top, bottom: r.bottom } });
  };
  const excludedNow = hasTrack && library.isDisliked(track);
  const onExclude = () => {
    if (!hasTrack) return;
    library.toggleDislike(track);
    flash(excludedNow ? 'Исключение снято' : 'Трек и исполнитель исключены из рекомендаций');
  };
  miniActionsRef.current = {
    like: () => {
      if (!hasTrack) return;
      library.toggleLike(track);
      flash(likedNow ? 'Убрано из любимых' : 'Добавлено в любимые');
    },
    dislike: onExclude,
  };
  const subtitle =
    view.kind === 'liked'
      ? 'Треки, отмеченные сердечком'
      : PROVIDER_NAMES[currentPlaylist?.provider || viewTracks[0]?.source] || '';

  return (
    <div className="app-viewport relative h-screen w-screen select-none overflow-hidden bg-[#0b0d16] text-white">
      <Backdrop cover={track.cover} theme={appearance.theme} />

      {appearance.environment !== 'off' && <EnvironmentEffects preset={appearance.environment} intensity={appearance.environmentIntensity} analyser={analyser} isPlaying={isPlaying} surfacesEnabled={!lyricsOpen} />}


      <input ref={shareInput} type="file" accept=".json,.wavely.json" className="hidden" onChange={importShared} />
      {/* Два элемента: пока один играет, второй готовит следующий трек для кроссфейда. */}
      {audio.backend !== 'rust' && <>
        <audio crossOrigin="anonymous" ref={audio.slots[0]} loop={repeat === 'one' && audio.activeSlot === 'a'} preload="metadata" />
        <audio crossOrigin="anonymous" ref={audio.slots[1]} loop={repeat === 'one' && audio.activeSlot === 'b'} preload="metadata" />
      </>}

      {/* Зона перетаскивания окна */}
      <div className="app-titlebar-drag absolute inset-x-0 top-0 z-20" aria-hidden="true" />

      <div className={`app-shell relative z-10 flex h-full flex-col gap-3 px-3 pb-3${page === 'settings' ? ' app-shell-settings' : ''}`}>
        <div className="app-workspace relative isolate flex min-h-0 flex-1 gap-3 pt-2.5">
          {appearance.layout.visualizer && page === 'playlist' && view.title === 'Моя волна' && (
            <div className="wave-canvas-container" aria-hidden="true">
              <WaveVisualizer analyser={analyser} isPlaying={isPlaying} />
            </div>
          )}
          <Sidebar page={panel || (page === 'playlist' ? 'library' : page)} onNavigate={handleNavigate} />

          <main className="app-main relative z-[1] min-h-0 min-w-0 flex-1 overflow-y-auto pr-1">
            {page === 'settings' ? (
              <div className="settings-design space-y-4">
                <nav className="settings-design-tabs flex flex-wrap gap-2" aria-label="Разделы настроек">


                  <button aria-pressed={settingsTab === 'updates'} className={`${ghostBtn} ${settingsTab === 'updates' ? 'bg-white/15' : ''}`} onClick={() => setSettingsTab('updates')}>Обновления</button>
                  <button aria-pressed={settingsTab === 'import'} className={`${ghostBtn} ${settingsTab === 'import' ? 'bg-white/15' : ''}`} onClick={() => setSettingsTab('import')}>Импорт библиотеки</button>
                  <button className={`${ghostBtn} ${settingsTab === 'appearance' ? 'bg-white/15' : ''}`} aria-pressed={settingsTab === 'appearance'} onClick={() => setSettingsTab('appearance')}>Внешний вид и расположение</button>
                  <button aria-pressed={settingsTab === 'sound'} className={`${ghostBtn} ${settingsTab === 'sound' ? 'bg-white/15' : ''}`} onClick={() => setSettingsTab('sound')}>Звук</button>
                  <button aria-pressed={settingsTab === 'local'} className={`${ghostBtn} ${settingsTab === 'local' ? 'bg-white/15' : ''}`} onClick={() => setSettingsTab('local')}>Мои файлы</button>
                  <button aria-pressed={settingsTab === 'services'} className={`${ghostBtn} ${settingsTab === 'services' ? 'bg-white/15' : ''}`} onClick={() => setSettingsTab('services')}>Сервисы</button>
                  <button aria-pressed={settingsTab === 'hotkeys'} className={`${ghostBtn} ${settingsTab === 'hotkeys' ? 'bg-white/15' : ''}`} onClick={() => setSettingsTab('hotkeys')}>Горячие клавиши</button>
                  <button className={`${ghostBtn} ${settingsTab === 'advanced' ? 'bg-white/15' : ''}`} aria-pressed={settingsTab === 'advanced'} onClick={() => setSettingsTab('advanced')}>Дополнительно</button>

                </nav>
                {settingsTab === 'appearance' ? <AppearanceSettings /> : settingsTab === 'sound' ? <SoundSettings /> : settingsTab === 'local' ? (
                  <LocalFilesSettings
                    onAdd={(tracks) => library.importTracks({ key: 'local-files', title: 'Мои файлы', provider: 'local', tracks })}
                    onPlay={(tracks) => playList(tracks, 0, 'Мои файлы')}
                  />
                ) : settingsTab === 'services' ? <PresenceSettings /> : settingsTab === 'hotkeys' ? <HotkeySettings /> : settingsTab === 'advanced' ? (
                                  <div className="space-y-4">
                                    <header>
                                      <h2 className="text-xl font-bold">Дополнительные настройки</h2>
                                      <p className="mt-1 text-sm appearance-muted">Управление аудиокэшем и параметрами доступа к YouTube через yt-dlp.</p>
                                    </header>
                                    <BannedArtistsSettings artists={library.bannedArtistList} onUnban={library.toggleArtistBan} />
                                                                        <ErrorBoundary label="Не удалось открыть кэш"><CacheSettings onOpenDownloads={() => setDownloadsOpen(true)} /></ErrorBoundary>
                                    <ErrorBoundary label="Не удалось открыть настройки браузера и прокси"><BrowserSettings /></ErrorBoundary>
                                  </div>
                                ) : settingsTab === 'import' ? (
                  <form onSubmit={(e) => { e.preventDefault(); handleImport(importUrl); }} className="glass space-y-4 rounded-2xl p-5">
                    <h2 className="text-xl font-bold">Импорт библиотеки</h2>
                    <p className="appearance-muted text-sm">YouTube, VK, Spotify и Deezer. VK читается только публично, без входа.</p>
                    <input value={importUrl} onChange={(e) => setImportUrl(e.target.value)} placeholder="Ссылка на плейлист или трек" className="appearance-input w-full rounded-xl px-4 py-3" />
                    <button className={ghostBtn} disabled={isLoading || !importUrl.trim()}>{isLoading ? 'Импортируем…' : 'Импортировать'}</button>
                    {importProgress && (() => {
                      const { stage, found, total } = importProgress;
                      const known = total > 0;
                      const pct = stage === 'done' ? 100 : known ? Math.min(100, Math.round((found / total) * 100)) : 0;
                      const label = stage === 'loading' ? 'Открываем плейлист…' : stage === 'done' ? `Готово: ${found} треков` : known ? `Загружено ${found} из ${total}` : `Найдено треков: ${found}`;
                      return (
                        <div className="space-y-1.5" role="progressbar" aria-label="Импорт плейлиста" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known || stage === 'done' ? pct : undefined} aria-valuetext={label}>
                          <div className="h-2 overflow-hidden rounded-full bg-white/10">
                            <div className={`h-full rounded-full bg-[var(--appearance-accent)] transition-[width] duration-300 ${known || stage === 'done' ? '' : 'animate-pulse'}`}
                              style={{ width: known || stage === 'done' ? `${pct}%` : stage === 'loading' ? '12%' : '40%' }} />
                          </div>
                          <p className="appearance-muted text-xs">{label}{known && stage !== 'done' ? ` · ${pct}%` : ''}</p>
                        </div>
                      );
                    })()}
                    {importLog.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="appearance-muted text-xs">Лог импорта</span>
                          <button type="button" className="appearance-muted text-xs underline-offset-2 hover:underline"
                            onClick={() => { navigator.clipboard?.writeText(importLog.join('\n')); flash('Лог скопирован', 2000); }}>Скопировать</button>
                        </div>
                        <pre ref={importLogRef} className="max-h-44 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-black/30 p-3 font-mono text-[11px] leading-5 text-white/70">{importLog.join('\n')}</pre>
                      </div>
                    )}
                    {error && <p className="text-sm text-red-200">{error}</p>}
                  </form>
                ) : <UpdateSettings />}

              </div>
            ) : (
              <div className="flex flex-col gap-5 pb-2">

                {error && (
                  <div className="rounded-xl border border-red-400/25 bg-red-500/10 px-4 py-2 text-sm text-red-200">
                    {error}
                  </div>
                )}
                {notice && (
                  <div className="glass rounded-xl px-4 py-2 text-sm text-white/80">{notice}</div>
                )}

                {page === 'home' && (
                  <HomePage isArtistBanned={library.isArtistBanned}
                    home={filteredHome}


                    onPlayTracks={playList}
                    onOpenCollection={openCollection}
                    onPrefetch={prefetchSoon}
                    onRetry={loadHome}
                    artists={artistCards}
                    favoriteGenres={favoriteGenres}
                    analyser={analyser}
                    isPlaying={isPlaying}
                    onArtist={(name) => openArtist(name)}
                    onGenre={searchGenre}
                    onForYou={() => {
                      setPage('playlist');
                      setView({ kind: 'wave', title: 'Моя волна' });
                      setFilter('');
                    }}
                  />
                )}

                {page === 'search' && <SearchPage isArtistBanned={library.isArtistBanned}
                  initialQuery={searchQuery} queryNonce={searchRevision}
                  onPlayTracks={playList} onOpenArtist={openArtist} onOpenCollection={openCollection} onOpenGenre={openGenre}
                  currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}
                  onMore={(e, track) => setMenu({ x: e.clientX, y: e.clientY, track })}
                />}
                {page === 'genre' && selectedGenre && <GenrePage genre={selectedGenre} onBack={() => setPage('search')} onPlayTracks={playList} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys} isArtistBanned={library.isArtistBanned} onMore={(e, track) => setMenu({ x: e.clientX, y: e.clientY, track })} />}
                {page === 'following' && <FollowedArtistsPage isArtistBanned={library.isArtistBanned} artists={library.followedArtists} onOpenArtist={openArtist} />}
                {page === 'stats' && <StatsPage stats={library.stats} likedTracks={library.likedTracks}
                  onPlay={(t) => playList([t], 0, t.title)} />}
                {page === 'artist' && <ArtistPage isArtistBanned={library.isArtistBanned}
                                  onToggleArtistBan={(name) => {
                                    const banned = library.isArtistBanned(name);
                                    library.toggleArtistBan(name);
                                    flash(banned ? 'Исполнитель разблокирован' : `Исполнитель «${name}» заблокирован`);
                                  }}
                  followed={library.isFollowing(selectedArtist)} onToggleFollow={library.toggleFollow}
                  artist={selectedArtist} onBack={() => setPage('search')}
                  onPlayTracks={playList} onOpenCollection={openCollection}
                  currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}
                  onMore={(e, track) => setMenu({ x: e.clientX, y: e.clientY, track })}
                />}
                {page === 'library' && <button className={ghostBtn} onClick={() => shareInput.current?.click()}>Открыть файл плейлиста</button>}
                {page === 'library' && (
                  <LibraryPage isArtistBanned={library.isArtistBanned}
                    playlists={playlists}
                    likedCount={likedTracks.length}
                    onOpenLiked={openLiked}
                    onOpenPlaylist={openPlaylist}
                    onNew={() => setDialog({ type: 'new', title: 'Новый плейлист', confirmLabel: 'Создать' })}
                  />
                )}

                {page === 'playlist' && (
                  <>

                    {view.kind === 'wave' && <p className="appearance-muted text-sm">Непрерывная персональная волна · новые треки добавляются по мере прослушивания</p>}
                    {/* Шапка списка */}
                    <header className="flex items-center gap-6 px-1">
                      {view.kind === 'liked' ? (
                        <div className="flex h-[118px] w-[118px] shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-500/60 to-indigo-500/60 shadow-xl">
                          <IconHeart filled className="h-12 w-12 text-white" />
                        </div>
                      ) : (
                        <Cover
                          src={currentPlaylist?.cover || viewTracks[0]?.cover}
                          className="h-[118px] w-[118px] rounded-xl shadow-xl"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <h1 className="truncate text-3xl font-bold">{viewTitle || 'Нет плейлиста'}</h1>
                        <p className="mt-1 truncate text-sm text-white/50">
                          {viewTracks.length || view.kind !== 'transient'
                            ? subtitle
                            : 'Вставьте ссылку или запрос и нажмите «Импорт», либо выберите что-нибудь на главной'}
                        </p>
                        {viewTracks.length > 0 && (
                          <span className="glass mt-3 inline-flex items-center rounded-lg px-2.5 py-1 text-xs text-white/70">
                            {viewTracks.length} {plural(viewTracks.length, ['трек', 'трека', 'треков'])} ·{' '}
                            {Math.floor(totalSec / 60)} мин {Math.round(totalSec % 60)} сек
                          </span>
                        )}
                        <div className="mt-4 flex flex-wrap items-center gap-2">
                          <button
                            onClick={() => viewTracks.length ? onViewPlay(0) : view.kind === 'wave' && startWave()}
                            className="flex h-9 items-center gap-2 rounded-xl bg-white px-4 text-sm font-medium text-black transition hover:bg-white/90 active:scale-95"
                          >
                            <IconPlay className="h-3.5 w-3.5" /> Играть всё
                          </button>
                          <button
                            onClick={() => setShuffle((v) => !v)}
                            aria-label="Перемешать"
                            title="Перемешать"
                            className={`glass flex h-9 w-10 items-center justify-center rounded-xl transition-colors ${
                              shuffle ? 'bg-white/20 text-white' : 'text-white/70 hover:bg-white/10'
                            }`}
                          >
                            <IconShuffle className="h-4 w-4" />
                          </button>

                          {view.kind === 'wave' && (
                            <button
                              type="button"
                              className={ghostBtn}
                              disabled={radio.status === 'loading'}
                              onClick={refreshWave}
                              title="Собрать волну заново"
                            >
                              <svg viewBox="0 0 24 24" className={`h-4 w-4 ${radio.status === 'loading' ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M20 12a8 8 0 1 1-2.6-5.9" /><path d="M20 4v4.5h-4.5" />
                              </svg>
                              Обновить
                            </button>
                          )}
                          {['transient', 'wave'].includes(view.kind) && viewTracks.length > 0 && (
                            <button
                              className={ghostBtn}
                              onClick={() =>
                                setDialog({ type: 'save', title: 'Сохранить как плейлист', initial: view.title, confirmLabel: 'Сохранить' })
                              }
                            >
                              <IconPlaylistAdd className="h-4 w-4" /> Сохранить
                            </button>
                          )}
                          {currentPlaylist?.url && (
                            <button className={ghostBtn} onClick={refreshCurrent} disabled={refreshing} title="Загрузить плейлист по ссылке заново">
                              {refreshing ? <IconSpinner className="h-4 w-4 animate-spin" /> : <IconRefresh className="h-4 w-4" />}
                              Обновить
                            </button>
                          )}
                          {currentPlaylist && (
                            <>
                              <button
                                className={ghostBtn}
                                title="Переименовать"
                                onClick={() =>
                                  setDialog({ type: 'rename', id: currentPlaylist.id, title: 'Переименовать плейлист', initial: currentPlaylist.title, confirmLabel: 'Сохранить' })
                                }
                              >
                                <IconEdit className="h-4 w-4" />
                              </button>
                              <button className={`${ghostBtn} hover:!text-red-200`} title="Удалить плейлист" onClick={deleteCurrent}>
                                <IconTrash className="h-4 w-4" />
                              </button>
                            </>
                          )}

                          <button className={ghostBtn} disabled={!viewTracks.length || preloadJob?.running} onClick={async () => {
                            const res = await window.api.preparePlaylist(viewTracks);
                            if (!res.ok) setError(res.error || 'Не удалось начать предзагрузку');
                            else { const status = await window.api.preloadStatus(); setPreloadJob(status.job); }
                          }}>Предзагрузить плейлист</button>
                          <button className={ghostBtn} disabled={!viewTracks.length} onClick={() => {
                            try { downloadPlaylist({ title: viewTitle, tracks: viewTracks, cover: currentPlaylist?.cover }); }
                            catch (e) { setError(e.message); }
                          }}>Поделиться файлом</button>
                          <button
                            className={`${ghostBtn} ${groupByArtist ? 'bg-white/15 text-white' : ''}`}
                            aria-pressed={groupByArtist}
                            onClick={() => setGroupByArtist((v) => !v)}
                          >По исполнителям</button>
                          <label className="glass ml-auto flex w-56 items-center gap-2 rounded-xl px-3 py-2 text-sm">
                            <IconSearch className="h-4 w-4 shrink-0 text-white/40" />
                            <input
                              value={filter}
                              onChange={(e) => setFilter(e.target.value)}
                              placeholder="Поиск в плейлисте"
                              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-white/35"
                            />
                          </label>
                        </div>
                      </div>
                    </header>

                    {preloadJob && <div className="glass rounded-xl p-3 text-sm text-white/65">
                      Предзагрузка: {preloadJob.completed} / {preloadJob.total}. Готово: {preloadJob.results.filter((r) => r.status === 'ready').length}.
                      {window.api?.runtime === 'tauri' && <button type="button" className="ml-3 underline" onClick={() => setDownloadsOpen(true)}>Подробности загрузок</button>}
                      {preloadJob.error && <p className="text-red-200">{preloadJob.error}</p>}
                      {preloadJob.running && <button className="ml-3 underline" onClick={() => window.api.cancelPreload()}>Остановить</button>}
                      <p className="mt-1 text-xs">{window.api?.runtime === 'tauri' ? 'Кэш — 2 ГиБ; старые неиспользуемые файлы очищаются автоматически, текущие аудиоэлементы защищены.' : 'Кэш на диске ограничен 512 МБ; старые файлы могут удаляться.'} Непроверенные песни остаются в основном списке.</p>
                    </div>}
                    {/* Список треков */}
                    <div className="rounded-2xl border border-white/[0.07] bg-black/25">
                      <TrackList onOpenArtist={openArtist} isArtistBanned={library.isArtistBanned}
                        items={workingItems}
                        groupByArtist={groupByArtist}
                        currentKey={currentKey}
                        isPlaying={isPlaying}
                        likedKeys={likedKeys}
                        onPlay={onViewPlay}
                        onMore={onTrackMore}
                        emptyText={
                          viewTracks.length
                            ? 'Ничего не найдено'
                            : view.kind === 'liked'
                              ? 'Пока пусто. Отметьте трек сердечком, и он появится здесь'
                              : 'Список пуст'
                        }
                      />
                    </div>
                    {view.kind === 'wave' && <div ref={waveListEnd} className="flex items-center gap-3 py-3 text-sm appearance-muted" role="status">
                      <span>{radio.status === 'loading' ? 'Подбираем следующую порцию музыки…' : radio.status === 'error' ? radio.error : 'Новые треки загружаются автоматически'}</span>
                      <button type="button" className={ghostBtn} disabled={radio.status === 'loading'} onClick={() => loadWaveMore({ anchor: track, force: true })}>
                        {radio.status === 'error' ? 'Повторить' : 'Загрузить ещё'}
                      </button>
                    </div>}
                    {failedItems.length > 0 && <section className="rounded-2xl border border-red-300/15 bg-black/20 p-2">
                      <h2 className="px-4 py-3 font-semibold text-red-200">Не удалось загрузить · {failedItems.length}</h2>
                      <p className="px-4 text-xs text-white/45">Причина может быть временной. Нажмите трек, чтобы попробовать снова.</p>
                      <TrackList onOpenArtist={openArtist} isArtistBanned={library.isArtistBanned} items={failedItems} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}
                        onPlay={onViewPlay} onMore={onTrackMore} />
                    </section>}
                  </>
                )}
              </div>
            )}
          </main>
        </div>

        <PlayerBar
          track={track}
          player={player}
          liked={likedNow}
          onLike={onLike}
          hasTrack={hasTrack}
          excluded={excludedNow}
          onExclude={onExclude}
          onOpenMiniPlayer={async () => {
            const result = await window.api?.miniPlayer?.toggle?.();
            if (result?.ok) setMiniPlayerVisible(result.visible);
          }}
          miniPlayerVisible={miniPlayerVisible}
          sleep={sleep}
          onOpenLyrics={() => setLyricsOpen(true)}
          onOpenArtist={(artist) => {
            if (!hasTrack) return;
            if (artist) { openArtist(artist); return; }
            if (!track.artist?.trim()) return;
            setLyricsOpen(false);
            setPanel(null);
            setSimilarTrack(track);
          }}
        />
      </div>

      {panel && (
        <ContentDialog
          title={panel === 'search' ? 'Поиск музыки' : panel === 'queue' ? 'Сейчас играет · очередь' : panel === 'foryou' ? 'Моя волна' : panel === 'import' ? 'Импорт плейлистов' : 'История прослушивания'}
          onClose={() => { setPanel(null); setConfirmClearHistory(false); }}
        >

          {panel === 'foryou' && <p className="mb-4 text-sm text-white/60">{radio.status === 'loading' ? 'Подбираем музыку…' : radio.status === 'error' ? radio.error : 'Персональная волна по истории, избранному и исключениям.'}</p>}

          {panel === 'history' && (
            <div className="mb-4 flex items-center justify-between gap-3 text-sm text-white/60">
              <p>Последние 200 треков · после 30 секунд прослушивания</p>
              <button className={ghostBtn} disabled={!history.length} onClick={() => setConfirmClearHistory(true)}>Очистить</button>
            </div>
          )}
          {panel === 'history' && confirmClearHistory && (
            <section role="alertdialog" aria-labelledby="clear-history-title" aria-describedby="clear-history-description"
              className="mb-5 rounded-2xl border border-fuchsia-300/20 bg-gradient-to-br from-fuchsia-500/10 to-indigo-500/10 p-5">
              <h3 id="clear-history-title" className="text-lg font-semibold">Очистить историю?</h3>
              <p id="clear-history-description" className="mt-2 text-sm text-white/60">История прослушивания будет удалена. Любимые треки и плейлисты останутся.</p>
              <div className="mt-4 flex justify-end gap-2">
                <button autoFocus className={ghostBtn} onClick={() => setConfirmClearHistory(false)}>Отмена</button>
                <button className="rounded-xl bg-white px-4 py-2 text-sm font-medium text-black hover:bg-white/90" onClick={() => {
                  library.clearHistory(); setConfirmClearHistory(false);
                }}>Очистить историю</button>
              </div>
            </section>
          )}
          {panel === 'queue' && <QueuePage queue={queue} index={index} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}
            onPlay={(i) => playTrack(i, queue, { wave: waveQueue })} onMove={moveQueued} onRemove={removeQueued}
            onMore={(e, track) => { setPanel(null); setMenu({ x: e.clientX, y: e.clientY, track }); }} />}
          {panel !== 'import' && panel !== 'queue' && <TrackList onOpenArtist={openArtist} isArtistBanned={library.isArtistBanned}
            items={(panel === 'queue' ? queue : panel === 'foryou' ? recommended.tracks : history).map((track, i) => ({ track, i }))}
            currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys}

            onPlay={(i) => playTrack(i, panel === 'foryou' ? radio.tracks : history, { wave: panel === 'foryou' })}
            onMore={(e, t) => { setPanel(null); setMenu({ x: e.clientX, y: e.clientY, track: t }); }}
            emptyText={panel === 'search' ? 'Введите название трека или исполнителя' : panel === 'queue' ? 'Очередь пуста. Включите трек или плейлист' : panel === 'foryou' ? 'Рекомендаций пока нет' : 'История пока пуста'}
          />}
        </ContentDialog>
      )}

      {lyricsOpen && (
        <FullscreenPlayer
          onOpenArtist={openArtist}
          track={track}
          hasTrack={hasTrack}
          player={player}
          liked={likedNow}
          onLike={onLike}
          excluded={excludedNow}
          onExclude={onExclude}
          lrc={lrc}
          onLrcFile={handleLrcFile}
          onTranscribe={handleTranscribe}
          transcribing={transcribing}
          lyricsStatus={lyricsStatus}
          error={error}
          onClose={() => setLyricsOpen(false)}
        />
      )}


      {menu && (
        <TrackMenu
          x={menu.x}
          y={menu.y}
          track={menu.track}
          liked={isLiked(menu.track)}
          artistBanned={library.isArtistBanned(menu.track)}
          onToggleArtistBan={menu.track.artist?.trim() ? () => {
            const banned = library.isArtistBanned(menu.track);
            library.toggleArtistBan(menu.track.artist);
            flash(banned ? 'Исполнитель разблокирован' : `Исполнитель «${menu.track.artist}» заблокирован`);
          } : undefined}
          onChooseVersion={menu.track.source && !['youtube', 'soundcloud', 'unknown'].includes(menu.track.source) ? () => setVersionTrack(menu.track) : undefined}
          onPlayNext={() => enqueue(menu.track, true)}
          onEnqueue={() => enqueue(menu.track)}
          disliked={library.isDisliked(menu.track)}
          onToggleDislike={() => {
            library.toggleDislike(menu.track);
            flash('Предпочтения рекомендаций обновлены');
          }}
          playlists={playlists}
          removableFrom={view.kind === 'playlist' ? view.playlistId : null}
          onToggleLike={() => library.toggleLike(menu.track)}
          onAddTo={(id) => {
            const pl = playlists.find((p) => p.id === id);
            flash(library.addToPlaylist(id, menu.track) ? `Добавлено в «${pl?.title}»` : 'Уже в этом плейлисте');
          }}
          onNewPlaylist={() =>
            setDialog({ type: 'addNew', track: menu.track, title: 'Новый плейлист', confirmLabel: 'Создать' })
          }
          onRemove={() => library.removeFromPlaylist(view.playlistId, menu.track)}
          onClose={() => setMenu(null)}
        />
      )}

      {downloadsOpen && <DownloadCenter onClose={() => setDownloadsOpen(false)} />}
      {similarTrack && <SimilarTracks isArtistBanned={library.isArtistBanned} track={similarTrack} onClose={() => setSimilarTrack(null)}
        onOpenArtist={(artist) => { setSimilarTrack(null); openArtist(artist); }}
        currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys} onPlayTracks={(tracks, index, title) => {
          playList(tracks, index, title);
        }} />}

      {versionTrack && <TrackVersions isArtistBanned={library.isArtistBanned} track={versionTrack} onClose={() => setVersionTrack(null)}
        onSelect={(candidate) => {
          const key = trackKey(versionTrack);
          library.setYtId(key, candidate.id);
          const patch = (t) => trackKey(t) === key ? { ...t, ytId: candidate.id } : t;
          setQueue((list) => list.map(patch));
          setView((value) => value.kind === 'transient' ? { ...value, tracks: value.tracks.map(patch) } : value);
          prefetchedRef.current.delete(key);
          setVersionTrack(null);
          flash('Версия сохранена. При следующем запуске трека будет использована она');
        }}
        onReset={async () => {
          const res = await window.api.resetTrackMatch(versionTrack);
          if (!res.ok) { setError(res.error || 'Не удалось сбросить соответствие'); return; }
          const key = trackKey(versionTrack);
          library.setYtId(key, null);
          const patch = (t) => { if (trackKey(t) !== key) return t; const { ytId, ...rest } = t; return rest; };
          setQueue((list) => list.map(patch));
          setView((value) => value.kind === 'transient' ? { ...value, tracks: value.tracks.map(patch) } : value);
          prefetchedRef.current.delete(key);
          setVersionTrack(null);
          flash('Автоматический подбор восстановлен');
        }} />}

      {picker && (
        <PlaylistPicker
          rect={picker.rect}
          track={picker.track}
          liked={isLiked(picker.track)}
          playlists={playlists}
          onToggleLike={() => library.toggleLike(picker.track)}
          onTogglePlaylist={(id) => {
            const pl = playlists.find((p) => p.id === id);
            const has = pl?.tracks.some((t) => trackKey(t) === trackKey(picker.track));
            if (has) {
              library.removeFromPlaylist(id, picker.track);
              flash(`Убрано из «${pl.title}»`);
            } else {
              library.addToPlaylist(id, picker.track);
              flash(`Добавлено в «${pl?.title}»`);
            }
          }}
          onNewPlaylist={() => {
            setDialog({ type: 'addNew', track: picker.track, title: 'Новый плейлист', confirmLabel: 'Создать' });
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}


      {dialog && (
        <NameDialog
          title={dialog.title}
          initial={dialog.initial}
          confirmLabel={dialog.confirmLabel}
          onSubmit={submitDialog}
          onClose={() => setDialog(null)}
        />
      )}

      {paletteOpen && (
        <CommandPalette
          entries={paletteEntries}
          onRun={runPaletteEntry}
          onSearch={(query) => paletteRef.current.openSearch(query)}
          onClose={() => setPaletteOpen(false)}
        />
      )}

      {welcomeOpen && <WelcomeScreen onComplete={(genres) => { setFavoriteGenres(genres); setHotkeys(readHotkeys()); setWelcomeOpen(false); }} />}

      {/* Кнопки окна должны идти ПОСЛЕДНИМИ в разметке: no-drag перекрывает drag-зоны
          только тех элементов, что стоят в DOM раньше (иначе оверлеи их блокируют) */}
      <WindowControls />
    </div>
  );
}

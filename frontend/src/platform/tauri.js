// Loaded only by the Tauri build; Electron continues to use its preload API.
const { invoke, convertFileSrc } = window.__TAURI__.core;
const unavailable = 'Эта функция ещё не перенесена в Rust-версию.';
const noopSubscription = () => () => {};
const failure = async () => ({ ok: false, error: unavailable, tracks: [], artists: [], sections: [], collections: [] });
const result = async (command, args, field) => {
  try { const data = await invoke(command, args); return { ok: true, ...(field ? { [field]: data } : {}) }; }
  catch (error) { return { ok: false, error: String(error) }; }
};
async function response(command, args = {}) {
  try { return await invoke(command, args); }
  catch (error) { return { ok: false, error: String(error), tracks: [], artists: [], collections: [] }; }
}
let pendingSave = Promise.resolve();
let saveError = null;
let sessionSaveError = null;
let pendingSessionSave = Promise.resolve();
function saveLibrary(data) {
  const snapshot = JSON.parse(JSON.stringify(data));
  pendingSave = pendingSave.then(() => invoke('library_save', { data: snapshot }))
    .then(() => { saveError = null; return { ok: true }; })
    .catch((error) => {
      saveError = String(error);
      window.dispatchEvent(new CustomEvent('wavely:backend-error', { detail: `Библиотека не сохранена: ${saveError}` }));
      return { ok: false, error: saveError };
    });
  return pendingSave;
}
async function closeWindow(exit = false) {
  window.dispatchEvent(new Event('wavely:flush-library'));
  await Promise.all([pendingSave, pendingSessionSave]);
  if (sessionSaveError) { window.alert(`Закрытие отменено: очередь не сохранена. ${sessionSaveError}`); return; }
  if (saveError) { window.alert(`Закрытие отменено: библиотека не сохранена. ${saveError}`); return; }
  if (exit) await invoke('desktop_exit');
  else await invoke('window_action', { action: 'close' });
}
function subscribeNative(name, callback) {
  let disposed = false;
  let unlisten;
  const listen = window.__TAURI__.event?.listen;
  if (!listen) return () => {};
  listen(name, (event) => { if (!disposed) callback(event.payload); })
    .then((cleanup) => { if (disposed) cleanup(); else unlisten = cleanup; })
    .catch(console.error);
  return () => { disposed = true; unlisten?.(); };
}
function windowCommand(action) {
  return invoke('window_action', { action }).catch((error) => {
    console.error('[window-action]', action, error);
    window.dispatchEvent(new CustomEvent('wavely:backend-error', { detail: `Окно (${action}): ${error}` }));
  });
}
const preparedPaths = new Map();
const nativePaths = new Map();
let retaining = Promise.resolve();
const api = {
  runtime: 'tauri',
  nativeAudio: {
    cancel: ({ token }) => invoke('native_audio_cancel', { token }),
    load: ({ url, token, volume, position = 0, autoplay = false, crossfade = 0 }) => {
      const path = nativePaths.get(url);
      if (!path) return Promise.reject(new Error('Native audio source was not prepared'));
      return invoke('native_audio_load', { token, path, volume, position, autoplay, crossfade });
    },
    // `rate` uses the same token-fenced control path as seek/pause/volume.
    control: ({ token, action, value = null }) => invoke('native_audio_control', { token, action, value }),
    status: () => invoke('audio_status'),
    effects: (settings) => invoke('audio_effects', { settings }),
    normalization: ({ token, gain }) => invoke('native_audio_normalization', { token, gain }),
    loudness: (url) => {
      const path = nativePaths.get(url);
      if (!path) return Promise.reject(new Error('Audio source is not prepared for loudness analysis'));
      if (path.startsWith('wavely-stream:')) return Promise.resolve({ skipped: true });
      return invoke('native_audio_loudness', { path });
    },
  },
  setInterfaceScale(value) {
    if (Number.isFinite(value) && value >= .8 && value <= 1) {
          invoke('interface_scale', { value: Math.round(value * .8 * 10000) / 10000 }).catch(console.error);
        }
  },
  artworkPixels: (url) => response('artwork_pixels', { url }),
  loadLibrary: () => result('library_load', {}, 'data'),
  saveLibrary,
  loadPlaybackSession: async () => {
    const loaded = await result('session_load', {}, 'data');
    if (!loaded.ok || loaded.data) return loaded;
    // Copy a legacy WebView session only when the native store is absent.
    try {
      const raw = localStorage.getItem('wavely.playback-session.v1');
      if (!raw) return loaded;
      const data = JSON.parse(raw);
      const migrated = await api.savePlaybackSession(data);
      return migrated.ok ? { ok: true, data } : { ok: true, data: null };
    } catch { return loaded; }
  },
  savePlaybackSession: (data) => {
    const snapshot = JSON.parse(JSON.stringify(data));
    pendingSessionSave = pendingSessionSave.then(() => invoke('session_save', { data: snapshot }))
      .then(() => { sessionSaveError = null; return { ok: true }; })
      .catch((error) => {
        sessionSaveError = String(error);
        window.dispatchEvent(new CustomEvent('wavely:backend-error', { detail: `Очередь не сохранена: ${error}` }));
        return { ok: false, error: sessionSaveError };
      });
    return pendingSessionSave;
  },
  // Tauri IPC is async; the close handler explicitly awaits this queued flush.
  saveLibrarySync: saveLibrary,
  importTracks: async (payload) => { try { return { ok: true, ...await invoke('library_import_tracks', { payload }) }; } catch (error) { return { ok: false, error: String(error) }; } },
  pickLocalFiles: () => result('local_pick_files', {}, 'tracks'),
  pickLocalFolder: () => result('local_pick_folder', {}, 'tracks'),
  localDuplicates: () => response('local_duplicates'),
  listeningUpdate: (payload) => response('listening_update', { payload }),
  listeningStatus: () => response('listening_status'),
  getStreamUrl: async (track) => {
    try {
      const path = await invoke('prepare_stream', { track });
      const streaming = path.startsWith('wavely-stream:');
      const url = streaming ? path : convertFileSrc(path);
      if (preparedPaths.size >= 64) {
        const oldest = preparedPaths.keys().next().value;
        preparedPaths.delete(oldest);
        nativePaths.delete(oldest);
      }
      preparedPaths.set(url, streaming || track.source === 'local' ? null : path);
      nativePaths.set(url, path);
      return { ok: true, url };
    }
    catch (error) { return { ok: false, error: String(error) }; }
  },
  retainAudioCache: (urls) => {
    const paths = [...new Set(urls.map((url) => preparedPaths.get(url)).filter(Boolean))];
    retaining = retaining.then(() => invoke('retain_audio_cache', { paths })).catch(console.error);
    return retaining;
  },
  prefetchStream: (track) => result('prefetch_stream', { track }),
  findLyrics: (track) => response('find_lyrics', { track }),
  transcribeTrack: failure,
  searchMusic: (payload) => response('search_catalog', { query: typeof payload === 'string' ? payload : payload?.query || '' }),
  searchCatalog: (query) => response('search_catalog', { query }), getArtist: (id) => response('discovery_request', { action: 'artist', payload: id }),
    suggestArtists: (query) => response('discovery_request', { action: 'suggest', payload: query }),
  getHome: () => response('discovery_request', { action: 'home', payload: null }),
  recommend: (payload) => response('discovery_request', { action: 'recommend', payload }), openCollection: (card) => response('open_collection', { card }),
  importPlaylist: (input) => response('import_playlist', { input }), findTrackVersions: (track, query) => response('search_catalog', { query: query?.trim() || `${track.artist || ''} ${track.title || ''}`.trim() }),
    // Match IDs live in the library/queue; the caller removes them and persists the library.
    resetTrackMatch: async () => ({ ok: true }),
  getBrowserSettings: () => response('network_settings', { action: 'browserGet' }),
  saveBrowserSettings: (settings) => response('network_settings', { action: 'browserSave', settings }),
  getYoutubeNetworkSettings: () => response('network_settings', { action: 'get' }),
  saveYoutubeNetworkSettings: (settings) => response('network_settings', { action: 'save', settings }),
  soundcloudStatus: async () => ({ ok: true, configured: false, enabled: false }),
  preparePlaylist: (tracks) => response('prepare_playlist', { tracks }),
  retryPreload: () => response('retry_preload'),
  preloadStatus: () => response('preload_status'), cancelPreload: () => response('cancel_preload'),
  cacheAvailability: (tracks) => response('cache_availability', { tracks }),
  audioCacheInfo: () => response('audio_cache_info'), clearAudioCache: () => response('clear_audio_cache'),
  presence: {
    get: () => invoke('presence_get'),
    save: async (settings) => {
          try { return { ok: true, settings: await invoke('presence_save', { settings }) }; }
          catch (error) { return { ok: false, error: String(error) }; }
        },
    update: (payload) => invoke('presence_update', { payload }).catch(console.error),
    lastfmLogin: async () => ({ ok: false, error: 'Last.fm ещё не перенесён в Rust-версию.' }),
    lastfmLogout: async () => ({ ok: false, error: 'Last.fm ещё не перенесён в Rust-версию.' }),
  },
  configureShortcuts: (bindings) => response('configure_shortcuts', { bindings }),
  suspendShortcuts: (suspended) => response('suspend_shortcuts', { suspended }),
    prepareShortcutOsd: (cover) => {
      invoke('osd_warm').catch(console.error);
      if (cover) response('artwork_pixels', { url: cover });
    },
    showShortcutOsd: async (payload) => {
      const response = await result('show_shortcut_osd', { payload });
      if (!response.ok) window.dispatchEvent(new CustomEvent('wavely:backend-error', { detail: `OSD: ${response.error}` }));
      return response;
    },
  onShortcut: (callback) => subscribeNative('shortcuts:triggered', callback), onImportProgress: (callback) => subscribeNative('import:progress', callback),
  onWindowActivity(callback) {
    let nativeVisible = true;
    const send = () => callback({ visible: nativeVisible && !document.hidden, focused: nativeVisible && document.hasFocus() });
    const unsubscribe = subscribeNative('window:activity', (activity) => {
      nativeVisible = activity?.visible !== false;
      if (document.documentElement) document.documentElement.dataset.nativeHidden = String(!nativeVisible);
      if (document.documentElement) document.documentElement.dataset.pageHidden = String(!nativeVisible || document.hidden);
      callback({ visible: nativeVisible && !document.hidden, focused: activity?.focused === true });
    });
    document.addEventListener('visibilitychange', send);
    window.addEventListener('focus', send); window.addEventListener('blur', send); send();
    return () => { unsubscribe(); document.removeEventListener('visibilitychange', send); window.removeEventListener('focus', send); window.removeEventListener('blur', send); };
  },
  miniPlayer: {
    toggle: () => response('mini_toggle'),
    update: (payload) => invoke('mini_update', { payload }).catch(console.error),
    sendLevels: (levels) => {
      if (!(levels instanceof Uint8Array) && !Array.isArray(levels)) return;
      if (levels.length !== 24) return;
      return invoke('mini_levels', { levels: Array.from(levels) }).catch(console.error);
    },
    onVisibility: (callback) => typeof callback === 'function' ? subscribeNative('mini-player:visibility', (visible) => callback(visible === true)) : () => {},
    onCommand: (callback) => typeof callback === 'function' ? subscribeNative('mini-player:command', callback) : () => {},
  },
  updates: {
    status: () => invoke('updates_status'),
    check: () => invoke('updates_check'),
    download: () => invoke('updates_download'),
    install: async () => {
      window.dispatchEvent(new Event('wavely:flush-library'));
      await Promise.all([pendingSave, pendingSessionSave]);
      if (saveError || sessionSaveError) throw new Error(`Установка отменена: данные не сохранены. ${saveError || sessionSaveError}`);
      return invoke('updates_install');
    },
    onState: (callback) => subscribeNative('updater-state', callback),
  },
  window: { minimize: () => windowCommand('minimize'), toggleMaximize: () => windowCommand('toggleMaximize'), close: () => closeWindow() },
};
window.api = api;
const syncMotionVisibility = () => { if (document.documentElement) document.documentElement.dataset.pageHidden = String(document.hidden || document.documentElement.dataset.nativeHidden === 'true'); };
document.addEventListener('visibilitychange', syncMotionVisibility);
syncMotionVisibility();
subscribeNative('desktop:quit-requested', () => closeWindow(true));
subscribeNative('osd:error', (error) => window.dispatchEvent(new CustomEvent('wavely:backend-error', { detail: `OSD: ${error}` })));
api.previewOsd = async (position) => {
  const style = getComputedStyle(document.documentElement);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const colors = Object.fromEntries(Object.entries({ background: 'panel', text: 'text', muted: 'muted', accent: 'accent', border: 'border' }).map(([key, token]) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = style.getPropertyValue(`--appearance-${token}`).trim() || '#141724';
    context.fillRect(0, 0, 1, 1);
    const data = context.getImageData(0, 0, 1, 1).data;
    return [key, `#${[...data].slice(0, 3).map((value) => value.toString(16).padStart(2, '0')).join('')}`];
  }));
  return api.showShortcutOsd({ action: 'volumeUp', position, volume: 50, repeat: 'off', title: 'Проверка OSD', artist: 'Wavely', isPlaying: false, colors, preview: true });
};
// Electron's CSS drag region is not recognized by WebView2.
document.addEventListener('mousedown', (event) => {
  if (event.button !== 0 || event.target.closest('button,input,select,textarea,a,[role="button"]')) return;
  for (let node = event.target; node instanceof Element; node = node.parentElement) {
    if (node.classList.contains('app-titlebar-drag') || node.className?.includes?.('app-region:drag') || node.style?.webkitAppRegion === 'drag') {
      windowCommand('drag'); break;
    }
  }
});
window.addEventListener('keydown', (event) => { if (event.altKey && event.key === 'F4') { event.preventDefault(); closeWindow(); } });

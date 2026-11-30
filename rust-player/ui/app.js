const $ = (id) => document.getElementById(id);
const invoke = window.__TAURI__?.core?.invoke;
let tracks = [];
let index = -1;
let playing = false;
let loaded = false;
let busy = false;
let wasPlaying = false;
let libraryData = {};
let libraryQueue = false;
const time = (n) => Number.isFinite(n) ? `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}` : '—';

function message(text, error = false) {
  $('message').textContent = text;
  $('message').classList.toggle('error', error);
}
async function run(work) {
  try { return await work(); } catch (error) { message(String(error), true); return undefined; }
}
function controls() {
  $('toggle').disabled = busy || index < 0;
  $('stop').disabled = busy || !loaded;
  $('previous').disabled = busy || index <= 0;
  $('next').disabled = busy || index < 0 || index >= tracks.length - 1;
  $('toggle').textContent = playing ? 'Пауза' : 'Воспроизвести';
  $('seek').disabled = busy || !loaded || Number($('seek').max) <= 0;
  $('volume').disabled = busy || !invoke;
  $('pick').disabled = busy || !invoke;
  $('collection').disabled = busy;
  $('open-collection').disabled = busy || !libraryGroups().length;
}
function renderQueue() {
  $('queue').replaceChildren();
  $('empty').hidden = tracks.length > 0;
  tracks.forEach((track, position) => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.textContent = `${position + 1}. ${track.artist ? `${track.artist} — ` : ''}${track.title}`;
    button.setAttribute('aria-current', String(position === index));
    button.disabled = busy;
    button.addEventListener('click', () => run(() => play(position)));
    li.append(button);
    $('queue').append(li);
  });
}
async function play(position) {
  if (busy || !tracks[position]) return;
  busy = true; controls(); renderQueue();
  try {
    message(libraryQueue && tracks[position].source !== 'local' ? 'Подготовка аудио через yt-dlp: скачивание до 120 секунд…' : 'Открытие файла…');
    if (libraryQueue) {
      await invoke('library_play', { source: tracks[position].source, id: String(tracks[position].id) });
    } else {
      await invoke('audio_play', { id: tracks[position].id });
    }
    index = position; loaded = true; playing = true; wasPlaying = false;
    $('current').textContent = [tracks[index].artist, tracks[index].title].filter(Boolean).join(' — ');
    message('Воспроизведение через Rust');
  } finally { busy = false; controls(); renderQueue(); }
}
function libraryGroups() {
  const valid = (items) => Array.isArray(items) ? items.filter((t) => t && t.id != null && typeof t.source === 'string' && t.title) : [];
  const likes = libraryData.likes && typeof libraryData.likes === 'object' ? Object.values(libraryData.likes) : [];
  return [
    { title: 'Любимые треки', tracks: valid(likes) },
    { title: 'История', tracks: valid(libraryData.history) },
    ...(Array.isArray(libraryData.playlists) ? libraryData.playlists.filter(Boolean).map((p) => ({ title: p.title || 'Плейлист', tracks: valid(p.tracks) })) : []),
  ].filter((group) => group.tracks.length);
}
function summarize(data) {
  libraryData = data;
  $('collection').replaceChildren();
  libraryGroups().forEach((group, position) => {
    const option = document.createElement('option');
    option.value = position;
    option.textContent = `${group.title} (${group.tracks.length})`;
    $('collection').append(option);
  });
  controls();
  const count = (value) => Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 0;
  $('library-summary').textContent = `Плейлисты: ${count(data.playlists)} · Избранное: ${count(data.likes)} · История: ${count(data.history)}. Данные сохранены отдельно; эта очередь в библиотеку не записывается.`;
}

$('open-collection').addEventListener('click', () => run(async () => {
  if (busy) return;
  const group = libraryGroups()[Number($('collection').value)];
  if (!group) return;
  await invoke('audio_control', { action: 'stop' });
  tracks = group.tracks;
  libraryQueue = true;
  index = -1; loaded = false; playing = false; wasPlaying = false;
  $('current').textContent = 'Трек не выбран';
  renderQueue(); controls();
  message(`${group.title}: выберите трек. Spotify/Deezer без ytId подбираются приблизительно.`);
}));
$('pick').addEventListener('click', () => run(async () => {
  if (busy) return;
  const selected = await invoke('local_pick_files');
  if (!selected.length) return;
  if (libraryQueue) {
    await invoke('audio_control', { action: 'stop' });
    tracks = []; index = -1; loaded = false; playing = false; wasPlaying = false;
    libraryQueue = false;
    $('current').textContent = 'Трек не выбран';
  }
  const seen = new Set(tracks.map((t) => t.id));
  for (const track of selected) if (!seen.has(track.id)) { tracks.push(track); seen.add(track.id); }
  renderQueue(); controls();
  message(`В очереди: ${tracks.length}`);
}));
$('reload').addEventListener('click', () => run(async () => summarize(await invoke('library_load'))));
$('import').addEventListener('click', () => run(async () => {
  if (!window.confirm('Скопировать library.json из Electron в отдельное хранилище? Исходник не изменится. Существующая тестовая библиотека не будет перезаписана.')) return;
  summarize(await invoke('library_import_electron'));
  message('Библиотека скопирована без изменения исходника');
}));
$('previous').addEventListener('click', () => run(() => play(index - 1)));
$('next').addEventListener('click', () => run(() => play(index + 1)));
$('toggle').addEventListener('click', () => run(async () => {
  if (busy) return;
  if (!loaded) return play(index);
  await invoke('audio_control', { action: playing ? 'pause' : 'resume' });
  playing = !playing; wasPlaying = false; controls();
}));
$('stop').addEventListener('click', () => run(async () => {
  await invoke('audio_control', { action: 'stop' });
  loaded = false; playing = false; wasPlaying = false; controls();
}));
$('volume').addEventListener('change', () => run(() => invoke('audio_control', { action: 'volume', value: Number($('volume').value) })));
$('seek').addEventListener('change', () => run(() => invoke('audio_control', { action: 'seek', value: Number($('seek').value) })));

async function poll() {
  try {
    if (invoke && !busy) {
      const status = await invoke('audio_status');
      if (busy) return;
      const finished = wasPlaying && !status.playing && playing && loaded;
      wasPlaying = status.playing;
      playing = status.playing;
      $('time').textContent = `${time(status.position)} / ${time(status.duration)}`;
      $('seek').max = status.duration || 0;
      if (document.activeElement !== $('seek')) $('seek').value = status.position;
      controls();
      if (finished) {
        loaded = false;
        if (index + 1 < tracks.length) await play(index + 1);
        else { controls(); message('Очередь завершена'); }
      }
    }
  } catch (error) { message(String(error), true); }
  finally { window.setTimeout(poll, 500); }
}

await run(async () => {
  if (!invoke) throw new Error('Откройте оболочку через cargo run, а не в браузере: требуется Rust-бэкенд Tauri.');
  const info = await invoke('backend_info');
  $('backend').textContent = info.backend;
  $('storage').textContent = `Отдельное хранилище: ${info.dataDir}`;
  $('pick').disabled = false;
  $('reload').disabled = false;
  $('import').disabled = !info.legacyLibraryAvailable;
  summarize(await invoke('library_load'));
  controls();
  poll();
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function setup(invoke) {
  const listeners = new Map();
  const window = {
    __TAURI__: { core: { invoke, convertFileSrc: (file) => `asset:${file}` } },
    addEventListener: (name, callback) => listeners.set(name, callback),
    dispatchEvent: (event) => listeners.get(event.type)?.(event),
    alert() {},
  };
  const context = { window, console, document: { addEventListener() {} },
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'tauri.js'), 'utf8'), context);
  return window;
}

test('Tauri bridge adapts library and prepared media responses', async () => {
  const calls = [];
  const window = setup(async (name, args) => {
    calls.push([name, args]);
    if (name === 'library_load') return { playlists: [] };
    if (name === 'prepare_stream') return 'C:/audio.m4a';
    if (name === 'search_catalog') return { ok: true, tracks: [] };
  });
  assert.equal((await window.api.loadLibrary()).ok, true);
  assert.equal((await window.api.getStreamUrl({ source: 'youtube', id: 'video' })).url, 'asset:C:/audio.m4a');
  assert.equal(calls[1][0], 'prepare_stream');
  assert.equal((await window.api.searchCatalog('query')).ok, true);
  assert.equal((await window.api.updates.status()).state.status, 'disabled');
});

test('opaque streams bypass assets, load natively and are never cache paths or loudness inputs', async () => {
  const calls = [];
  const window = setup(async (command, args) => {
    calls.push([command, args]);
    if (command === 'prepare_stream') return 'wavely-stream:42';
  });
  const result = await window.api.getStreamUrl({ source: 'youtube', id: 'video' });
  assert.equal(result.url, 'wavely-stream:42');
  await window.api.nativeAudio.load({ url: result.url, token: 1, volume: 0.2 });
  assert.equal(calls.at(-1)[0], 'native_audio_load');
  assert.equal(calls.at(-1)[1].path, result.url);
  assert.equal((await window.api.nativeAudio.loudness(result.url)).skipped, true);
  await window.api.retainAudioCache([result.url]);
  assert.equal(calls.at(-1)[0], 'retain_audio_cache');
  assert.equal(calls.at(-1)[1].paths.length, 0);
  await assert.rejects(window.api.nativeAudio.load({ url: 'https://untrusted.example/audio', token: 2, volume: 1 }), /not prepared/);
});

test('cache info and clearing preserve the success contract and byte counters', async () => {
  const window = setup(async (command) => {
    if (command === 'audio_cache_info') return { ok: true, bytes: 2048, files: 2, protectedFiles: 1, reclaimableBytes: 1024 };
    if (command === 'clear_audio_cache') return { ok: true, removedFiles: 1, removedBytes: 1024, protectedFiles: 1 };
    throw Error('unexpected command');
  });
  assert.equal((await window.api.audioCacheInfo()).ok, true);
  assert.equal((await window.api.audioCacheInfo()).reclaimableBytes, 1024);
  assert.equal((await window.api.clearAudioCache()).removedFiles, 1);
});

test('alternative versions use Rust search and reset allows the caller to clear its mapping', async () => {
  let query;
  const window = setup(async (command, args) => { assert.equal(command, 'search_catalog'); query = args.query; return { ok: true, tracks: [] }; });
  assert.equal((await window.api.findTrackVersions({ artist: 'Artist', title: 'Song' }, '')).ok, true);
  assert.equal(query, 'Artist Song');
  assert.equal((await window.api.resetTrackMatch()).ok, true);
});

test('Discord settings save wraps the Rust settings in the UI response contract', async () => {
  const settings = { discord: { enabled: true, clientId: '12345678901234567' }, lastfm: { enabled: false } };
  const window = setup(async (command) => { assert.equal(command, 'presence_save'); return settings; });
  const response = await window.api.presence.save({ discord: settings.discord });
  assert.equal(response.ok, true);
  assert.equal(response.settings.discord.clientId, settings.discord.clientId);
});

test('Tauri scale uses WebView zoom rather than shrinking the CSS viewport', async () => {
  const calls = [];
  const window = setup(async (name, args) => calls.push([name, args]));
  window.api.setInterfaceScale(.8);
  window.api.setInterfaceScale(1);
  window.api.setInterfaceScale(.83);
  for (const value of [1.1, .5, .64, NaN, Infinity, '1', null]) window.api.setInterfaceScale(value);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['interface_scale', { value: .64 }], ['interface_scale', { value: .8 }],
    ['interface_scale', { value: .664 }],
  ]);
});

function loadAppearance(saved, { runtime = 'tauri', revised } = {}) {
  const module = { exports: {} };
  const storage = new Map();
  if (saved) storage.set('wavely.appearance', JSON.stringify(saved));
  if (revised) storage.set('wavely.appearance.scale-v2', JSON.stringify(revised));
  const window = setup(async () => {});
  if (runtime !== 'tauri') {
    delete window.__TAURI__;
    window.api = { setInterfaceScale() {} };
  }
  window.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  const source = fs.readFileSync(path.join(__dirname, '../lib/appearance.js'), 'utf8');
  const { code } = require('esbuild').transformSync(source, { format: 'cjs' });
  vm.runInNewContext(code, {
    module, exports: module.exports, window,
    document: { documentElement: { dataset: {} } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
  });
  return { ...module.exports, storage };
}

test('Tauri migrates unversioned scales to the compact 100% baseline without changing Electron storage', () => {
  for (const interfaceScale of [.64, .8, 1, 1.1]) {
    const saved = { theme: 'nord', interfaceScale, environment: 'rain', layout: { genres: false }, sidebar: { order: ['queue'], hidden: ['search'] } };
    const appearance = loadAppearance(saved);
    const settings = appearance.readAppearance();
    assert.equal(settings.interfaceScale, 1);
    assert.equal(settings.interfaceScaleVersion, 2);
    assert.equal(settings.theme, 'nord');
    assert.equal(settings.environment, 'rain');
    assert.equal(settings.layout.genres, false);
    assert.equal(settings.sidebar.order[0], 'queue');
    assert.equal(settings.sidebar.hidden[0], 'search');
    appearance.applyAppearance({ ...settings, interfaceScale: .85 });
    assert.equal(appearance.readAppearance().interfaceScale, .85);
    assert.equal(appearance.storage.get('wavely.appearance'), JSON.stringify(saved));
    const revised = JSON.parse(appearance.storage.get('wavely.appearance.scale-v2'));
    assert.equal(revised.interfaceScaleVersion, 2);
    assert.equal(loadAppearance(saved, { revised }).readAppearance().interfaceScale, .85);
    assert.equal(appearance.applyAppearance({}).interfaceScale, 1);
  }
});

test('versioned Tauri settings clamp to 80–100% while Electron stays at 80–110%', () => {
  const tauri = loadAppearance();
  for (const [value, expected] of [[.64, .8], [.8, .8], [.95, .95], [1.1, 1]]) {
    assert.equal(tauri.normalizeAppearance({ interfaceScale: value, interfaceScaleVersion: 2 }).interfaceScale, expected);
  }
  const electron = loadAppearance({ interfaceScale: 1.1 }, { runtime: 'electron' });
  assert.equal(electron.readAppearance().interfaceScale, 1.1);
  assert.equal(Object.hasOwn(electron.readAppearance(), 'interfaceScaleVersion'), false);
  assert.equal(electron.normalizeAppearance({ interfaceScale: .8 }).interfaceScale, .8);
  electron.applyAppearance(electron.readAppearance());
  assert.equal(electron.storage.has('wavely.appearance.scale-v2'), false);
});

test('Tauri bridge queues snapshots and flushes before closing', async () => {
  const calls = [];
  const window = setup(async (name, args) => calls.push([name, args]));
  const data = { history: ['first'] };
  const first = window.api.saveLibrary(data);
  data.history.push('later');
  window.addEventListener('wavely:flush-library', () => window.api.saveLibrarySync({ history: ['flush'] }));
  await window.api.window.close();
  await first;
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['library_save', { data: { history: ['first'] } }],
    ['library_save', { data: { history: ['flush'] } }],
    ['window_action', { action: 'close' }],
  ]);
});

test('save failure reports error and prevents close', async () => {
  let closed = false;
  const window = setup(async (name) => { if (name === 'library_save') throw Error('disk full'); closed = true; });
  let error;
  window.addEventListener('wavely:backend-error', (event) => { error = event.detail; });
  assert.equal((await window.api.saveLibrary({})).ok, false);
  await window.api.window.close();
  assert.equal(closed, false);
  assert.match(error, /disk full/);
});

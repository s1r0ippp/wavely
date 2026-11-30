const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function setup() {
  const context = {};
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, 'playback-load.js'), 'utf8')
    .replace(/^export /gm, '');
  vm.runInContext(source, context);
  return context;
}

test('rejects an event from an old request, element, or source URL', () => {
  const { isCurrentAudioRequest } = setup();
  const element = { src: 'stream-b' };
  const request = { id: 2, element, url: 'stream-b' };

  assert.equal(isCurrentAudioRequest(request, request, 2, element), true);
  assert.equal(isCurrentAudioRequest(request, request, 3, element), false);
  assert.equal(isCurrentAudioRequest(request, request, 2, { src: 'stream-b' }), false);
  element.src = 'stream-c';
  assert.equal(isCurrentAudioRequest(request, request, 2, element), false);
});

test('does not fail a request when its audio is already playing', () => {
  const { isAudioAlreadyPlaying } = setup();
  assert.equal(isAudioAlreadyPlaying({ currentTime: 2.1, paused: false }), true);
  assert.equal(isAudioAlreadyPlaying({ currentTime: 2, paused: false }), false);
  assert.equal(isAudioAlreadyPlaying({ currentTime: 5, paused: true }), false);
});

test('does not mistake an intentional source abort for the current source', () => {
  const { isCurrentAudioRequest } = setup();
  const element = { src: 'new-stream' };
  const request = { id: 8, element, url: 'old-stream' };
  assert.equal(isCurrentAudioRequest(request, request, 8, element), false);
});

function playbackSetup({ crossfade = 0, resolveStream } = {}) {
  const context = setup();
  const tracks = ['unavailable', 'original', 'following'].map((id) => ({ id, title: id }));
  const state = { index: 1, error: '', loading: false, commits: 0, stops: 0, extensions: 0 };
  const element = () => ({ src: '', currentTime: 0, paused: true, handlers: new Map(),
    addEventListener(name, fn) { this.handlers.set(name, fn); },
    removeEventListener(name, fn) { if (this.handlers.get(name) === fn) this.handlers.delete(name); },
    play() { this.paused = false; return Promise.resolve(); } });
  const outgoing = element();
  outgoing.src = 'original-stream';
  outgoing.paused = false;
  const incoming = element();
  const audio = {
    audioRef: { current: outgoing },
    prepareSpare: () => outgoing.paused ? null : incoming,
    commitCrossfade: () => { state.commits++; outgoing.paused = true; audio.audioRef.current = incoming; },
  };
  const ref = (current) => ({ current });
  Object.assign(context, {
    useCallback: (fn) => fn, queue: tracks, audio, audioRef: audio.audioRef,
    library: { isArtistBanned: () => false },
    reqRef: ref(0), activeLoadRef: ref(null), waveEpoch: ref(0), recordedRef: ref(null),
    failuresRef: ref(0), failedKeysRef: ref(new Set()), playRef: ref(null), failRef: ref(null),
    crossfadeRef: ref(crossfade), fadeRef: ref(0), overlapRef: ref(false),
    queueStateRef: ref({ queue: tracks, index: 1, wave: false }),
    optsRef: ref({ shuffle: false, repeat: 'off' }), playbackIntent: ref(0),
    waveLoadMoreRef: ref(async () => { state.extensions++; }), MAX_AUTO_SKIPS: 4,
    trackKey: (t) => t.id, plural: () => 'трека',
    disarmWatchdog: () => {}, armWatchdog: () => {}, flash: () => {}, setYtId: () => {},
    setWaveQueue: () => {}, setQueue: () => {}, setIndex: (i) => { state.index = i; },
    setLrc: () => {}, setLyricsStatus: () => {}, setError: (v) => { state.error = v; },
    setIsLoading: (v) => { state.loading = v; }, resumeAnalyser: async () => {}, console,
    prepareTrackLoudness: () => {}, readFx: () => ({ normalize: false }),
    stop: () => { state.stops++; for (const a of [outgoing, incoming]) { a.paused = true; a.src = ''; } },
    window: { api: { findLyrics: async () => null,
      getStreamUrl: resolveStream || (async (t) => t.id === 'unavailable'
        ? { ok: false, error: 'offline' } : { ok: true, url: t.id + '-stream' }) } },
  });
  const app = fs.readFileSync(path.join(__dirname, '../App.jsx'), 'utf8');
  vm.runInContext(app.slice(app.indexOf('function pickPlayable('), app.indexOf('const ghostBtn =')), context);
  const start = app.indexOf('  const playTrack =');
  vm.runInContext(app.slice(start, app.indexOf('  playRef.current = playTrack;', start)) + '\nplayRef.current = playTrack; this.playTrack = playTrack;', context);
  return { context, tracks, state, outgoing, incoming };
}

test('personal artist ban blocks playback and rejects late stream resolution', async () => {
  const direct = playbackSetup();
  direct.context.library.isArtistBanned = () => true;
  await direct.context.playTrack(1, direct.tracks);
  assert.equal(direct.state.stops, 0, 'blocked selection never starts a request');
  let resolve;
  const pending = playbackSetup({ resolveStream: () => new Promise((done) => { resolve = done; }) });
  const play = pending.context.playTrack(1, pending.tracks);
  pending.context.library.isArtistBanned = () => true;
  resolve({ ok: true, url: 'late-stream' });
  await play;
  assert.equal(pending.outgoing.paused, true);
  assert.equal(pending.outgoing.src, '');
  assert.equal(pending.state.loading, false);
});

for (const crossfade of [0, 2]) {
  for (const wave of [false, true]) {
    test(`manual prev failure stops instead of returning to original (crossfade=${crossfade}, wave=${wave})`, async () => {
      const { context, tracks, state, outgoing, incoming } = playbackSetup({ crossfade });
      await context.playTrack(0, tracks, { wave });
      assert.equal(state.index, 0);
      assert.match(state.error, /unavailable.*offline/);
      assert.equal(state.loading, false);
      assert.equal(outgoing.paused, true);
      assert.equal(incoming.paused, true);
      assert.equal(state.commits, 0);
      assert.equal(state.extensions, 0);
      assert.equal(context.activeLoadRef.current, null);
    });
  }
}

test('prev and next preserve manual intent, including asynchronous wave continuation', async () => {
  const { context, tracks, state } = playbackSetup();
  const calls = [];
  Object.assign(context, {
    index: 1, currentTime: 0, waveQueue: false, currentKey: 'original', track: tracks[1],
    shuffle: false, repeat: 'off',
  });
  context.audio.seek = () => assert.fail('prev should select the previous track');
  const app = fs.readFileSync(path.join(__dirname, '../App.jsx'), 'utf8');
  const start = app.indexOf('  const nextIndex =');
  vm.runInContext(app.slice(start, app.indexOf('  // Кроссфейд на естественном', start)) + '\nthis.advance = next;', context);
  const prevStart = app.indexOf('  const prev =');
  vm.runInContext(app.slice(prevStart, app.indexOf('  // Играть список', prevStart)) + '\nthis.previous = prev;', context);
  await context.previous();
  await new Promise(setImmediate);
  assert.equal(state.index, 0);
  assert.match(state.error, /unavailable/);
  assert.equal(context.audioRef.current.paused, true);

  await context.advance();
  await new Promise(setImmediate);
  assert.equal(state.index, 2);
  assert.equal(context.audioRef.current.src, 'following-stream');

  context.playRef.current = (...args) => calls.push(args);
  context.index = 2;
  context.waveQueue = true;
  context.currentKey = 'following';
  context.queueStateRef.current = { queue: [...tracks, { id: 'more' }], index: 2, wave: true };
  await context.advance();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 3);
  assert.equal(calls[0][2].auto, false);
  await context.advance({ auto: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1][2].auto, true);
});

test('automatic failures stop at the skip limit without looping back to failed tracks', async () => {
  const { context, state } = playbackSetup({ resolveStream: async () => ({ ok: false, error: 'offline' }) });
  const tracks = Array.from({ length: 6 }, (_, i) => ({ id: String(i), title: String(i) }));
  await context.playTrack(0, tracks, { auto: true });
  await new Promise(setImmediate);
  assert.equal(state.index, 3);
  assert.equal(context.failedKeysRef.current.size, 4);
  assert.equal(context.activeLoadRef.current, null);
  assert.match(state.error, /4/);
});

test('automatic continuation skips an unavailable track and starts the next playable one', async () => {
  const { context, tracks, state } = playbackSetup({ crossfade: 2 });
  await context.playTrack(0, tracks, { auto: true });
  await new Promise(setImmediate);
  assert.equal(state.index, 1);
  assert.equal(context.audioRef.current.src, 'original-stream');
  assert.equal(context.audioRef.current.paused, false);
  assert.equal(state.error, '');
  assert.equal(state.commits, 0);
});

test('manual skips stop previous audio while natural transitions retain crossfade', async () => {
  for (const auto of [false, true]) {
    const { context, tracks, state, incoming } = playbackSetup({ crossfade: 2 });
    await context.playTrack(2, tracks, { auto });
    assert.equal(state.commits, auto ? 1 : 0);
    assert.equal(state.stops, auto ? 0 : 1);
    if (auto) assert.equal(context.audioRef.current, incoming);
    assert.equal(context.audioRef.current.src, 'following-stream');
  }
});

test('a late failed manual request cannot stop or skip a newer playing track', async () => {
  let rejectOld;
  const { context, tracks, state } = playbackSetup({ crossfade: 2,
    resolveStream: (t) => t.id === 'unavailable' ? new Promise((resolve) => { rejectOld = resolve; })
      : Promise.resolve({ ok: true, url: t.id + '-stream' }),
  });
  const old = context.playTrack(0, tracks);
  await context.playTrack(2, tracks);
  const stops = state.stops;
  rejectOld({ ok: false, error: 'late failure' });
  await old;
  assert.equal(state.index, 2);
  assert.equal(state.stops, stops);
  assert.equal(state.error, '');
  assert.equal(context.audioRef.current.paused, false);
});

function watchdogSetup() {
  const context = setup();
  const pending = new Map();
  const failures = [];
  let serial = 0;
  Object.assign(context, {
    useCallback: (fn) => fn,
    watchdogRef: { current: null }, activeLoadRef: { current: null }, reqRef: { current: 1 },
    failRef: { current: (reason, request) => failures.push(request) },
    delays: [],
    setTimeout: (fn, ms) => { context.delays.push(ms); pending.set(++serial, fn); return serial; },
    clearTimeout: (id) => pending.delete(id), setIsLoading: () => {},
  });
  const app = fs.readFileSync(path.join(__dirname, '../App.jsx'), 'utf8');
  const start = app.indexOf('  const disarmWatchdog =');
  const end = app.indexOf('  useEffect(', start);
  vm.runInContext(app.slice(start, end) + '\nthis.arm = armWatchdog; this.disarm = disarmWatchdog;', context);
  const request = { id: 1, trackId: 'youtube:a', element: null, url: null };
  context.activeLoadRef.current = request;
  return { context, pending, failures, request };
}

test('watchdog times out URL resolution even before an audio element is assigned', () => {
  const { context, pending, failures, request } = watchdogSetup();
  context.arm(request);
  [...pending.values()][0]();
  assert.deepEqual(failures, [request]);
});

test('queued old watchdog cannot fail a new request, even if clearTimeout is too late', () => {
  const { context, pending, failures, request } = watchdogSetup();
  context.arm(request);
  const oldCallback = [...pending.values()][0];
  const next = { id: 2, element: null, url: null };
  context.reqRef.current = 2;
  context.activeLoadRef.current = next;
  context.arm(next);
  oldCallback();
  assert.equal(failures.length, 0);
  assert.equal(pending.size, 1);
});

test('watchdog cannot skip playing audio; success and cleanup do not rearm it', () => {
  const { context, pending, failures, request } = watchdogSetup();
  request.element = { src: 'stream-a', currentTime: 15, paused: false };
  request.url = 'stream-a';
  context.arm(request);
  [...pending.values()][0]();
  assert.equal(failures.length, 0);
  assert.equal(pending.size, 0);
  request.started = true;
  context.arm(request);
  assert.equal(pending.size, 0);
  request.started = false;
  context.arm(request);
  context.disarm();
  assert.equal(pending.size, 0);
});

test('resolution gets 75 seconds and media startup gets its own 30 seconds', () => {
  const { context, request } = watchdogSetup();
  context.arm(request);
  request.element = { src: 'stream', currentTime: 0, paused: true };
  request.url = 'stream';
  context.arm(request);
  assert.deepEqual(context.delays, [75000, 30000]);
});

test('queued resolution watchdog cannot fail the same request after media startup is armed', () => {
  const { context, request, pending, failures } = watchdogSetup();
  context.arm(request);
  const old = [...pending.values()][0];
  request.element = { src: 'stream', currentTime: 0, paused: true };
  request.url = 'stream';
  context.arm(request);
  old();
  assert.equal(failures.length, 0);
  [...pending.values()][0]();
  assert.deepEqual(failures, [request]);
});

test('successful play keeps pending metadata position restoration until request replacement', async () => {
  const { context, tracks, outgoing } = playbackSetup();
  await context.playTrack(1, tracks, { position: 42 });
  const restore = outgoing.handlers.get('loadedmetadata');
  assert.equal(typeof restore, 'function');
  outgoing.duration = 100;
  restore();
  assert.equal(outgoing.currentTime, 42);
  await context.playTrack(2, tracks);
  assert.equal(outgoing.handlers.has('loadedmetadata'), false);
  restore();
  assert.equal(outgoing.currentTime, 42);
});

test('track identity is part of audio event validation', () => {
  const { isCurrentAudioRequest } = setup();
  const element = { src: 'stream' };
  const request = { id: 1, trackId: 'youtube:a', element, url: 'stream' };
  assert.equal(isCurrentAudioRequest(request, request, 1, element, 'youtube:b'), false);
});

function eventsSetup() {
  const context = setup();
  const handlers = new Map();
  const failures = [];
  let arms = 0;
  const element = {
    src: 'stream-b', currentTime: 10, paused: false, error: { code: 2 },
    addEventListener: (name, handler) => handlers.set(name, handler),
  };
  const request = { id: 2, trackId: 'youtube:b', element, url: element.src };
  Object.assign(context, {
    elements: [element], audioRef: { current: element }, activeLoadRef: { current: request },
    reqRef: { current: 2 }, trackIdRef: { current: request.trackId }, failuresRef: { current: 1 },
    failRef: { current: (...args) => failures.push(args) },
    armWatchdog: () => { arms++; }, disarmWatchdog: () => {}, setIsLoading: () => {},
    overlapRef: { current: false }, sleep: { consumeTrackEnd: () => false }, next: () => {},
  });
  const app = fs.readFileSync(path.join(__dirname, '../App.jsx'), 'utf8');
  const start = app.indexOf('    const isActive = (event)');
  const end = app.indexOf('    return () => {', start);
  vm.runInContext(app.slice(start, end), context);
  return { element, request, context, failures, handlers, arms: () => arms };
}

test('canplay cannot disarm a startup watchdog before playing', () => {
  const { context, element, request, handlers } = eventsSetup();
  let disarms = 0;
  context.disarmWatchdog = () => { disarms++; };
  handlers.get('canplay')({ currentTarget: element });
  assert.equal(disarms, 0);
  handlers.get('playing')({ currentTarget: element });
  assert.equal(request.started, true);
  assert.equal(disarms, 1);
  handlers.get('canplay')({ currentTarget: element });
  assert.equal(disarms, 2);
});

test('audio errors and stalled events do not skip an already playing track', () => {
  const { element, failures, handlers, arms } = eventsSetup();
  handlers.get('error')({ currentTarget: element });
  handlers.get('stalled')({ currentTarget: element });
  assert.equal(failures.length, 0);
  assert.equal(arms(), 0);
  assert.equal(handlers.has('abort'), false);
});

test('ended continues automatically, but fading and overlapping audio cannot advance the queue', () => {
  const { context, element, handlers } = eventsSetup();
  const calls = [];
  context.next = (options) => calls.push(options);
  handlers.get('ended')({ currentTarget: { ...element } });
  context.overlapRef.current = true;
  handlers.get('ended')({ currentTarget: element });
  assert.equal(calls.length, 0);
  context.overlapRef.current = false;
  handlers.get('ended')({ currentTarget: element });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auto, true);
});

test('stale source and fading audio events are ignored; real startup errors still fail', () => {
  const { element, request, failures, handlers, arms } = eventsSetup();
  element.currentTime = 0;
  element.src = 'old-stream';
  handlers.get('error')({ currentTarget: element });
  handlers.get('stalled')({ currentTarget: element });
  assert.equal(failures.length, 0);
  assert.equal(arms(), 0);
  element.src = request.url;
  handlers.get('error')({ currentTarget: { ...element } });
  assert.equal(failures.length, 0);
  element.error.code = 1;
  handlers.get('error')({ currentTarget: element });
  assert.equal(failures.length, 0);
  element.error.code = 2;
  handlers.get('error')({ currentTarget: element });
  assert.equal(failures.length, 1);
  assert.equal(failures[0][1], request);
});

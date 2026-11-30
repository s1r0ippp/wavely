import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeMedia } from './media.js';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
function fakeBridge() {
  const calls = [];
  let status = { token: 0, playing: false, paused: true, ended: false, position: 0, duration: 120, volume: 1 };
  return {
    calls,
    snapshot: (patch) => { status = { ...status, ...patch }; },
    cancel: async (args) => { calls.push(['cancel', args]); status = { ...status, token: args.token, playing: false, paused: true, ended: false }; },
    load: async (args) => { calls.push(['load', args]); if (args.token < status.token) throw new Error('stale'); status = { ...status, token: args.token, position: args.position, volume: args.volume }; },
    control: async (args) => {
      calls.push(['control', args]);
      if (args.token !== status.token) return;
      if (args.action === 'resume') status = { ...status, playing: true, paused: false, ended: false };
      if (args.action === 'pause') status = { ...status, playing: false, paused: true };
      if (args.action === 'seek') status.position = args.value;
      if (args.action === 'volume') status.volume = args.value;
    },
    status: async () => ({ ...status }),
  };
}

test('src does not decode; load prepares paused with actual gain and restores before resume', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge, 0.125);
  media.src = 'asset://local.wav';
  assert.equal(bridge.calls.filter(([name]) => name === 'load').length, 0);
  media.currentTime = 30;
  media.addEventListener('loadedmetadata', () => { media.currentTime = 42; }, { once: true });
  await media.play();
  const load = bridge.calls.find(([name]) => name === 'load')[1];
  assert.deepEqual({ volume: load.volume, position: load.position, autoplay: load.autoplay }, { volume: 0.125, position: 30, autoplay: false });
  const resume = bridge.calls.findIndex(([, args]) => args.action === 'resume');
  assert.ok(bridge.calls.slice(0, resume).some(([, args]) => args.action === 'seek' && args.value === 42));
  assert.equal(media.duration, 120);
  assert.equal(media.paused, false);
});

test('late load cannot play or publish events after replacement', async () => {
  const bridge = fakeBridge();
  const original = bridge.load;
  const slow = deferred();
  bridge.load = async (args) => { if (args.url === 'old') await slow.promise; return original(args); };
  const media = new NativeMedia(bridge);
  media.src = 'old';
  const oldToken = media.token;
  const old = assert.rejects(media.play(), { name: 'AbortError' });
  await new Promise((resolve) => setImmediate(resolve));
  media.src = 'new';
  await media.play();
  slow.resolve();
  await old;
  assert.ok(media.token > oldToken);
  assert.equal(bridge.calls.some(([, args]) => args.token === oldToken && args.action === 'resume'), false);
  assert.equal(media.src, 'new');
  assert.equal(media.paused, false);
});

test('stop immediately cancels in-flight load and leaves native output silent', async () => {
  const bridge = fakeBridge();
  const slow = deferred();
  const original = bridge.load;
  bridge.load = async (args) => { await slow.promise; return original(args); };
  const media = new NativeMedia(bridge);
  media.src = 'track';
  const pending = assert.rejects(media.play(), { name: 'AbortError' });
  await new Promise((resolve) => setImmediate(resolve));
  const oldToken = media.token;
  media.stop();
  assert.ok(media.token > oldToken);
  assert.equal(bridge.calls.at(-1)[0], 'cancel');
  assert.equal((await bridge.status()).playing, false);
  slow.resolve();
  await pending;
  assert.equal((await bridge.status()).playing, false);
  assert.equal(media.readyState, 0);
});

test('pause never synthesizes ended, including a late ended snapshot', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  media.src = 'track';
  await media.play();
  let ended = 0;
  media.addEventListener('ended', () => { ended += 1; });
  media.pause();
  await media.poll();
  bridge.snapshot({ ended: true });
  await media.poll();
  assert.equal(ended, 0);
  assert.equal(media.paused, true);
});

test('pause during preparation prevents autoplay', async () => {
  const bridge = fakeBridge();
  const slow = deferred();
  const original = bridge.load;
  bridge.load = async (args) => { await slow.promise; return original(args); };
  const media = new NativeMedia(bridge);
  media.src = 'track';
  const pending = assert.rejects(media.play(), { name: 'AbortError' });
  await new Promise((resolve) => setImmediate(resolve));
  media.pause();
  slow.resolve();
  await pending;
  assert.equal(bridge.calls.some(([, args]) => args.action === 'resume'), false);
});

test('only one poll is in flight; mismatching status is ignored', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  media.src = 'track';
  await media.play();
  const slow = deferred();
  let calls = 0;
  bridge.status = () => { calls += 1; return slow.promise; };
  const first = media.poll();
  await media.poll();
  assert.equal(calls, 1);
  slow.resolve({ token: media.token - 1, position: 99, ended: true });
  await first;
  assert.equal(media.currentTime, 0);
  assert.equal(media.ended, false);
});

test('ended fires once; repeat-one restarts same source with a fresh token', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  media.src = 'track';
  await media.play();
  let ended = 0;
  media.addEventListener('ended', () => { ended += 1; });
  bridge.snapshot({ playing: false, paused: false, ended: true, position: 120 });
  await media.poll();
  await media.poll();
  assert.equal(ended, 1);
  await media.play();
  media.loop = true;
  const token = media.token;
  bridge.snapshot({ playing: false, paused: false, ended: true, position: 120 });
  await media.poll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(media.token > token);
  assert.equal(media.src, 'track');
  assert.equal(media.currentTime, 0);
  assert.equal(media.paused, false);
  assert.equal(ended, 1);
});

test('native transition replaces facade generation without cancel or preparation seek', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge, 0.2);
  media.src = 'first';
  await media.play();
  const oldToken = media.token;
  bridge.calls.length = 0;
  assert.equal(media.prepareTransition(3), true);
  media.src = 'second';
  assert.ok(media.token > oldToken);
  assert.equal(bridge.calls.length, 0, 'outgoing sink is not cancelled by src');
  await media.play();
  const load = bridge.calls.find(([name]) => name === 'load')[1];
  assert.equal(load.crossfade, 3);
  assert.equal(load.autoplay, false);
  assert.equal(bridge.calls.some(([name, args]) => name === 'cancel' || args.action === 'seek'), false);
  assert.equal(bridge.calls.at(-1)[1].action, 'resume');
  media.src = 'manual';
  await media.play();
  assert.equal(bridge.calls.filter(([name]) => name === 'load').at(-1)[1].crossfade, 0);
  assert.ok(bridge.calls.some(([name]) => name === 'cancel'));
});

test('transition arming requires active playback and stop clears it', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  assert.equal(media.prepareTransition(2), false);
  media.src = 'first';
  await media.play();
  for (const value of [0, -1, NaN, Infinity]) assert.equal(media.prepareTransition(value), false);
  assert.equal(media.prepareTransition(2), true);
  media.stop();
  media.src = 'manual';
  await media.load();
  assert.equal(bridge.calls.filter(([name]) => name === 'load').at(-1)[1].crossfade, 0);
  assert.equal(media.paused, true, 'prepare-only never starts playback');
});

test('pause during transition decoding cancels both sinks and prevents late resume', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  media.src = 'first';
  await media.play();
  const slow = deferred();
  const original = bridge.load;
  bridge.load = async (args) => { await slow.promise; return original(args); };
  media.prepareTransition(2);
  media.src = 'second';
  const pending = assert.rejects(media.play(), { name: 'AbortError' });
  await new Promise((resolve) => setImmediate(resolve));
  const token = media.token;
  media.pause();
  assert.equal(bridge.calls.at(-1)[0], 'cancel');
  slow.resolve();
  await pending;
  assert.equal(bridge.calls.some(([, args]) => args.token === token && args.action === 'resume'), false);
  assert.equal(media.paused, true);
});

test('rate is applied before resume and retained across source changes', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  media.playbackRate = 0.5;
  media.src = 'first';
  await media.play();
  const resume = bridge.calls.findIndex(([, args]) => args.action === 'resume');
  assert.ok(bridge.calls.slice(0, resume).some(([, args]) => args.action === 'rate' && args.value === 0.5));
  media.pause();
  media.playbackRate = 1.5;
  assert.equal(bridge.calls.at(-1)[1].value, 1.5);
  media.src = 'second';
  await media.play();
  assert.equal(bridge.calls.filter(([, args]) => args.action === 'rate').at(-1)[1].value, 1.5);
  for (const invalid of [0, 3, NaN, Infinity, -1, 1.1]) media.playbackRate = invalid;
  assert.equal(media.playbackRate, 1.5);
});

test('rate changed during load is applied to the prepared source', async () => {
  const bridge = fakeBridge();
  const slow = deferred();
  const original = bridge.load;
  bridge.load = async (args) => { await slow.promise; return original(args); };
  const media = new NativeMedia(bridge);
  media.src = 'track';
  const pending = media.play();
  await new Promise((resolve) => setImmediate(resolve));
  media.playbackRate = 2;
  slow.resolve();
  await pending;
  assert.equal(bridge.calls.filter(([, args]) => args.action === 'rate').at(-1)[1].value, 2);
  assert.equal(bridge.calls.at(-1)[1].action, 'resume');
});

test('stream buffering freezes position without ending and resumes with canplay', async () => {
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  media.src = 'wavely-stream:1';
  await media.play();
  const events = [];
  for (const name of ['waiting', 'canplay', 'playing', 'ended', 'error']) media.addEventListener(name, () => events.push(name));
  bridge.snapshot({ buffering: true, position: 4, ended: true });
  await media.poll();
  await media.poll();
  assert.equal(media.currentTime, 4);
  assert.equal(media.ended, false);
  assert.equal(media.paused, false);
  assert.equal(media.readyState, 2);
  assert.deepEqual(events, ['waiting']);
  bridge.snapshot({ buffering: false, ended: false, position: 4.1 });
  await media.poll();
  assert.deepEqual(events, ['waiting', 'canplay', 'playing']);
  bridge.snapshot({ error: 'Streaming read failed', ended: true });
  await media.poll();
  await media.poll();
  assert.equal(media.error.message, 'Streaming read failed');
  assert.equal(events.filter((event) => event === 'error').length, 1);
  assert.equal(events.includes('ended'), false);
});

test('volume and mute use native controls; no DOM or AudioContext is needed', async () => {
  assert.equal(typeof globalThis.AudioContext, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');
  const bridge = fakeBridge();
  const media = new NativeMedia(bridge);
  media.src = 'track';
  media.muted = true;
  await media.load();
  assert.equal(bridge.calls.find(([name]) => name === 'load')[1].volume, 0);
  media.volume = 0.3;
  media.muted = false;
  assert.equal(bridge.calls.at(-1)[1].value, 0.3);
  media.playbackRate = 2;
  assert.equal(media.playbackRate, 2);
  assert.equal(bridge.calls.at(-1)[1].action, 'rate');
  assert.equal(bridge.calls.at(-1)[1].value, 2);
  const other = new NativeMedia(bridge);
  assert.ok(other.token > media.token);
  assert.ok(Number.isSafeInteger(other.token));
});

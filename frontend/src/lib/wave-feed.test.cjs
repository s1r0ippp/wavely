const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const source = buildSync({ entryPoints: [path.join(__dirname, 'wave-feed.js')], bundle: true, format: 'cjs', platform: 'node', write: false }).outputFiles[0].text;
function factory() {
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports });
  return module.exports.createWaveFeed;
}
const track = (id, artist = 'Artist') => ({ id: `video${String(id).padStart(6, '0')}`, title: `Track ${id}`, artist, source: 'youtube', duration: 120 });
const batch = (start, count = 30) => Array.from({ length: count }, (_, index) => track(start + index));
function setup(overrides = {}) {
  let state;
  const preferences = { seeds: [track(1).id], dislikes: {}, followedArtists: [], genres: [] };
  const create = factory();
  const feed = create({
    recommend: async () => ({ ok: true, tracks: batch(10) }),
    search: async () => ({ ok: true, tracks: batch(100) }),
    getPreferences: () => preferences,
    onChange: (next) => { state = next; },
    random: () => 0,
    ...overrides,
  });
  return { feed, preferences, get state() { return state; } };
}

test('wave appends unique batches beyond the initial 23 tracks and excludes prior videos', async () => {
  const calls = [];
  const data = setup({ recommend: async (payload) => {
    calls.push(payload);
    return { ok: true, tracks: calls.length === 1 ? batch(10, 23) : [track(10), ...batch(40)] };
  } });
  await data.feed.load();
  assert.equal(data.state.tracks.length, 23);
  const old = data.state.tracks;
  await data.feed.load({ anchor: track(12) });
  assert.equal(data.state.tracks.length, 53);
  assert.equal(data.state.tracks[0], old[0]);
  assert.equal(new Set(data.state.tracks.map((item) => item.id)).size, 53);
  assert.ok(calls[1].exclude.includes(track(10).id));
});

test('concurrent loads coalesce and adopted sessions discard late old responses', async () => {
  let resolve;
  let calls = 0;
  const data = setup({ recommend: () => { calls += 1; return new Promise((done) => { resolve = done; }); } });
  const first = data.feed.load();
  const second = data.feed.load();
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(calls, 1);
  data.feed.adopt([track(500)]);
  resolve({ ok: true, tracks: batch(10) });
  await first;
  assert.equal(data.state.tracks.length, 1);
  assert.equal(data.state.tracks[0].id, track(500).id);
});

test('disliked artists and tracks are excluded; following gets priority without changing prior order', async () => {
  const data = setup({ recommend: async () => ({ ok: true, tracks: [track(10, 'Blocked'), track(11, 'Other'), track(12, 'Followed'), track(13, 'Other')] }) });
  data.preferences.dislikes = { blocked: track(1, 'Blocked') };
  data.preferences.followedArtists = [{ name: 'Followed' }];
  await data.feed.load();
  assert.equal(data.state.tracks.length, 3);
  assert.equal(data.state.tracks[0].id, track(12).id);
  assert.ok(data.state.tracks.every((item) => item.artist !== 'Blocked'));
});

test('transient errors use a cooldown and can be retried without erasing tracks', async () => {
  let time = 0;
  let fail = false;
  let start = 10;
  const data = setup({ now: () => time, recommend: async () => {
    if (fail) throw new Error('Offline');
    const tracks = batch(start); start += 30;
    return { ok: true, tracks };
  } });
  await data.feed.load();
  fail = true;
  await data.feed.load();
  assert.equal(data.state.status, 'error');
  assert.equal(data.state.tracks.length, 30);
  fail = false;
  assert.equal((await data.feed.load()).length, 0);
  time = 16000;
  await data.feed.load();
  assert.equal(data.state.status, 'ready');
  assert.equal(data.state.tracks.length, 60);
});

test('wave keeps a 500-track metadata window and a bounded set of recent exclusions', async () => {
  let start = 10;
  const calls = [];
  const data = setup({ recommend: async (payload) => {
    calls.push(payload);
    const tracks = batch(start); start += 30;
    return { ok: true, tracks };
  } });
  for (let i = 0; i < 175; i++) await data.feed.load();
  assert.equal(data.state.tracks.length, 500);
  assert.equal(new Set(data.state.tracks.map((item) => item.id)).size, 500);
  assert.ok(calls.every((call) => call.exclude.length <= 5000));
  assert.ok(calls[calls.length - 1].exclude.length <= 5000);
});

test('unheard queue items and fast-skipped anchors never become recommendation seeds', async () => {
  const calls = [];
  const data = setup({ recommend: async (payload) => { calls.push(payload); return { ok: true, tracks: batch(100 + calls.length * 30) }; } });
  await data.feed.load();
  await data.feed.load({ anchor: track(77) });
  for (const call of calls) assert.deepEqual(Array.from(call.seeds), [track(1).id]);
});

test('cold start keeps genre discovery until a track qualifies for recommendations', async () => {
  let searches = 0;
  const calls = [];
  const data = setup({
    search: async ({ query }) => { searches += 1; assert.equal(query, 'Ambient music'); return { ok: true, tracks: batch(100, 23) }; },
    recommend: async (payload) => { calls.push(payload); return { ok: true, tracks: batch(200) }; },
  });
  data.preferences.seeds = [];
  data.preferences.genres = ['Ambient'];
  await data.feed.load();
  await data.feed.load();
  assert.equal(searches, 2);
  assert.equal(calls.length, 0);
  data.preferences.seeds = [track(101).id];
  await data.feed.load({ force: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(Array.from(calls[0].seeds), [track(101).id]);
  assert.equal(data.state.tracks.length, 53);
});

test('wave starts from different seeds on every launch', async () => {
  const firstSeeds = async (random) => {
    const calls = [];
    const data = setup({ random, recommend: async (payload) => { calls.push(payload.seeds); return { ok: true, tracks: batch(10) }; } });
    data.preferences.seeds = [track(1).id, track(2).id, track(3).id, track(4).id, track(5).id];
    data.preferences.extraSeeds = Array.from({ length: 12 }, (_, i) => track(50 + i));
    await data.feed.load();
    return calls[0];
  };
  const a = await firstSeeds(() => 0);
  const b = await firstSeeds(() => 0.99);
  assert.notDeepEqual(a, b);
  assert.equal(a.length, 4);
  assert.equal(b.length, 4);
});

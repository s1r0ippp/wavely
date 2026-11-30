const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const url = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const statsUrl = readFile(path.join(__dirname, 'listening-stats.js'), 'utf8').then(url);
const statsModule = statsUrl.then((value) => import(value));
const library = Promise.all([readFile(path.join(__dirname, 'library.js'), 'utf8'), statsUrl])
  .then(([source, value]) => import(url(source.replaceAll("'./listening-stats'", JSON.stringify(value)))));
const now = Date.parse('2026-11-10T12:00:00Z');
const track = { id: 'one', source: 'spotify', title: 'One', artist: 'Artist', duration: 999, streamUrl: 'discard' };

test('listening deltas are immutable and plays are explicitly counted once by the caller', async () => {
  const { recordListening, summarizeStats } = await statsModule;
  const initial = { days: {} };
  let stats = recordListening(initial, track, 15, { now });
  stats = recordListening(stats, track, 15, { now, countPlay: true });
  stats = recordListening(stats, track, 15, { now });
  assert.deepEqual(initial, { days: {} });
  const entry = stats.days['2026-11-10'].tracks['spotify:one'];
  assert.equal(entry.seconds, 45);
  assert.equal(entry.count, 1);
  assert.equal(entry.track.streamUrl, undefined);
  assert.equal(summarizeStats(stats, 'week', now).seconds, 45);
  stats = recordListening(stats, track, 0, { now, countPlay: true });
  assert.equal(summarizeStats(stats, 'week', now).topTracks[0].count, 2);
  for (const seconds of [-1, NaN, Infinity, '15', 0]) assert.equal(recordListening(stats, track, seconds, { now }), stats);
  assert.equal(recordListening(stats, null, 15, { now }), stats);
});

test('UTC retention and week/month boundaries use actual seconds, not track duration', async () => {
  const { recordListening, summarizeStats, normalizeStats } = await statsModule;
  let stats = { days: {} };
  for (const [date, seconds] of [['2026-08-12', 1], ['2026-08-13', 2], ['2026-10-11', 4], ['2026-10-12', 8], ['2026-11-03', 16], ['2026-11-04', 32], ['2026-11-10', 64]]) {
    stats = recordListening(stats, track, seconds, { now: Date.parse(`${date}T23:59:59Z`), countPlay: true });
  }
  stats = normalizeStats(stats, now);
  assert.equal(Object.keys(stats.days).length, 6);
  assert.equal(stats.days['2026-08-12'], undefined);
  const week = summarizeStats(stats, 'week', now);
  assert.equal(week.seconds, 96);
  assert.equal(week.count, 2);
  assert.equal(week.uniqueTracks, 1);
  assert.equal(week.topTracks.length, 1);
  assert.equal(summarizeStats(stats, 'month', now).seconds, 120);
  assert.deepEqual(normalizeStats({ days: { '2026-11-31': {}, bad: {}, '2026-11-11': {}, '2026-11-09': null } }, now), { days: {} });
});

test('daily metadata is capped at 500 but totals and existing track updates remain accurate', async () => {
  const { recordListening, normalizeStats } = await statsModule;
  let stats = { days: {} };
  for (let i = 0; i < 502; i++) stats = recordListening(stats, { ...track, id: i }, 15, { now, countPlay: true });
  stats = recordListening(stats, { ...track, id: 0 }, 5, { now });
  const day = stats.days['2026-11-10'];
  assert.equal(Object.keys(day.tracks).length, 500);
  assert.equal(day.seconds, 502 * 15 + 5);
  assert.equal(day.count, 502);
  assert.equal(day.tracks['spotify:0'].seconds, 20);
  assert.deepEqual(normalizeStats(JSON.parse(JSON.stringify(stats)), now), stats);
});

test('top repeats aggregate across days and providers stay distinct', async () => {
  const { recordListening, summarizeStats } = await statsModule;
  let stats = { days: {} };
  for (const timestamp of [now - 86400000, now]) {
    for (let i = 0; i < 7; i++) {
      stats = recordListening(stats, { ...track, id: i }, 10 + i, { now: timestamp, countPlay: true });
    }
  }
  stats = recordListening(stats, { ...track, id: 0, source: 'youtube' }, 3, { now });
  const summary = summarizeStats(stats, 'week', now);
  assert.equal(summary.uniqueTracks, 8);
  assert.deepEqual(summary.topTracks.map((t) => t.track.id), [6, 5, 4, 3, 2]);
});

test('preferences are deduplicated equal shares totaling 100, never listening-derived', async () => {
  const { preferenceShares } = await statsModule;
  assert.deepEqual(preferenceShares(null), []);
  assert.deepEqual(preferenceShares(['rock', 'rock', null, '', { id: 'pop', name: 'Pop' }, 'jazz']).map((g) => g.percentage), [34, 33, 33]);
  assert.deepEqual(preferenceShares(['rock']), [{ id: 'rock', name: 'rock', percentage: 100 }]);
});

test('forgotten favorites are liked tracks with no retained plays, capped and deduplicated', async () => {
  const { recordListening, forgottenFavorites } = await statsModule;
  const liked = [
    { id: 'played', source: 'spotify', title: 'Played' },
    { id: 'silent', source: 'spotify', title: 'Silent' },
    { id: 'silent', source: 'spotify', title: 'Silent again' },
    { id: 'other', source: 'youtube', title: 'Same id, other provider' },
    { id: 'nodata', source: 'spotify', title: 'No statistics at all' },
    null,
    { title: 'No id' },
  ];
  const stats = recordListening({ days: {} }, { id: 'played', source: 'spotify' }, 15, { now, countPlay: true });
  assert.deepEqual(forgottenFavorites(liked, stats, now).map((t) => `${t.source}:${t.id}`),
    ['spotify:silent', 'youtube:other', 'spotify:nodata']);
  assert.equal(forgottenFavorites(liked, stats, now, 2).length, 2);
  assert.deepEqual(forgottenFavorites(null, stats, now), []);
  assert.deepEqual(forgottenFavorites(liked, null, now).map((t) => t.id), ['played', 'silent', 'other', 'nodata']);
  // За окном хранения прослушивание не сохраняется, значит трек снова считается забытым.
  const old = recordListening({ days: {} }, { id: 'played', source: 'spotify' }, 15, { now: now - 200 * 86400000, countPlay: true });
  assert.equal(forgottenFavorites(liked, old, now)[0].id, 'played');
});

test('following uses stable IDs, slim metadata and newest-first ordering', async () => {
  const { toggleFollow, followedList, isFollowing, normalizeFollowing } = await library;
  const a = { id: 'a', name: 'Same', cover: 'cover', extra: 'discard' };
  const initial = {};
  const next = toggleFollow(toggleFollow(initial, a, 1), { id: 'b', name: 'Same' }, 2);
  assert.deepEqual(initial, {});
  assert.deepEqual(followedList(next).map((artist) => artist.id), ['b', 'a']);
  assert.deepEqual(next.a, { id: 'a', name: 'Same', cover: 'cover', followedAt: 1 });
  assert.equal(isFollowing(next, a), true);
  assert.equal(isFollowing(next, 'a'), true);
  assert.equal(isFollowing(next, 'toString'), false);
  assert.equal(toggleFollow(next, {}).a, next.a);
  assert.deepEqual(Object.keys(toggleFollow(next, a)), ['b']);
  assert.deepEqual(normalizeFollowing(JSON.parse(JSON.stringify(next))), next);
  assert.deepEqual(normalizeFollowing([a]), {});
});

test('normalization migrates legacy state and ytId patch preserves following and listening totals', async () => {
  const { normalize, EMPTY, applyYtId, toggleFollow } = await library;
  const { recordListening } = await statsModule;
  assert.deepEqual(normalize(), EMPTY);
  const stats = recordListening({ days: {} }, track, 15, { now, countPlay: true });
  const following = toggleFollow({}, { id: 'a', name: 'Artist' }, 1);
  const state = { ...EMPTY, stats, following };
  const next = applyYtId(state, 'spotify:one', 'resolved');
  assert.equal(next.following, following);
  assert.equal(next.stats.days['2026-11-10'].seconds, 15);
  assert.equal(next.stats.days['2026-11-10'].tracks['spotify:one'].track.ytId, 'resolved');
  assert.equal(state.stats.days['2026-11-10'].tracks['spotify:one'].track.ytId, undefined);
  assert.equal(applyYtId(next, 'spotify:one', 'resolved'), next);
  assert.deepEqual(normalize({ following }).following, following);
});

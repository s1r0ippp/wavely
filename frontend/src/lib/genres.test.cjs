const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');

const genres = readFile(path.join(__dirname, 'genres.js'), 'utf8')
  .then((source) => import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`));

test('catalog has unique stable IDs, Russian labels, English queries and two levels', async () => {
  const { GENRES, POPULAR_GENRES } = await genres;
  const all = GENRES.flatMap((parent) => [parent, ...parent.children]);
  assert.ok(all.length >= 80 && all.length <= 100);
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length);
  for (const entry of all) {
    assert.match(entry.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.match(entry.name, /[А-Яа-яЁё]/);
    assert.match(entry.query, /^[a-z0-9][a-z0-9 &-]*$/);
    assert.ok(Array.isArray(entry.aliases));
    assert.ok(entry.aliases.every((alias) => typeof alias === 'string' && alias.trim()));
  }
  for (const parent of GENRES) {
    assert.ok(Array.isArray(parent.children) && parent.children.length > 0);
    assert.ok(parent.children.every((child) => !('children' in child)));
  }
  for (const id of ['electronic', 'hip-hop', 'rock', 'metal', 'jazz', 'classical', 'pop', 'rnb', 'folk', 'reggae', 'ambient', 'world', 'latin', 'experimental']) {
    assert.ok(GENRES.some((entry) => entry.id === id), id);
  }
  assert.deepEqual(POPULAR_GENRES, GENRES.slice(0, 12));
  assert.equal(POPULAR_GENRES.length, 12);
});

test('every catalog ID, label, canonical query and alias finds its descriptor', async () => {
  const { GENRES, matchGenres } = await genres;
  for (const entry of GENRES.flatMap((parent) => [parent, ...parent.children])) {
    for (const query of [entry.id, entry.name, entry.query, ...entry.aliases]) {
      assert.ok(matchGenres(query).some(({ id }) => id === entry.id), `${entry.id}: ${query}`);
    }
  }
});

test('required genres and bilingual aliases rank exact matches first', async () => {
  const { matchGenres } = await genres;
  const cases = [
    ['phonk', 'phonk'], ['фонк', 'phonk'], ['fonk', 'phonk'],
    ['drift', 'drift-phonk'], ['дрифт фонк', 'drift-phonk'],
    ['brazilian', 'brazilian-phonk'], ['бразильский фонк', 'brazilian-phonk'],
    ['synthwave', 'synthwave'], ['ретровейв', 'synthwave'], ['retroveiv', 'synthwave'],
    ['postpunk', 'post-punk'], ['постпанк', 'post-punk'], ['пост-панк', 'post-punk'],
    ['dark ambient', 'dark-ambient'], ['дарк эмбиент', 'dark-ambient'],
    ['lofi', 'lofi'], ['lo-fi', 'lofi'], ['лоуфай', 'lofi'], ['loufai', 'lofi'],
    ['hiphop', 'hip-hop'], ['r&b', 'rnb'], ['хип-хоп', 'hip-hop'],
  ];
  for (const [query, id] of cases) assert.equal(matchGenres(query)[0]?.id, id, query);
});

test('normalizes case, accents, Cyrillic transliteration, hyphens and spaces', async () => {
  const { matchGenres } = await genres;
  for (const query of ['POST-PUNK', '  post   punk  ', 'post—punk', 'PÓST PÜNK', 'пост—панк', 'postpank']) {
    assert.equal(matchGenres(query)[0]?.id, 'post-punk', query);
  }
  for (const query of ['LO FI', 'lo–fi', 'лоу фай', 'ЛОУ-ФАЙ']) {
    assert.equal(matchGenres(query)[0]?.id, 'lofi', query);
  }
  assert.equal(matchGenres('reggaetón')[0]?.id, 'reggaeton');
  assert.equal(matchGenres('reggaeto\u0301n')[0]?.id, 'reggaeton');
  assert.equal(matchGenres('тёмный эмбиент')[0]?.id, 'dark-ambient');
  assert.equal(matchGenres('temnyi embient')[0]?.id, 'dark-ambient');
});

test('ranks exact before prefix before substring, with stable catalog ordering', async () => {
  const { matchGenres } = await genres;
  const metal = matchGenres('metal').map(({ id }) => id);
  assert.equal(metal[0], 'metal');
  assert.ok(metal.includes('death-metal'));
  const hop = matchGenres('hop').map(({ id }) => id);
  assert.ok(hop.indexOf('hip-hop') < hop.indexOf('chillhop'));
  const wave = matchGenres('wave').map(({ id }) => id);
  assert.deepEqual(wave, ['synthwave', 'chillwave']);
  assert.deepEqual(matchGenres('wave'), matchGenres('wave'));
});

test('results expose parent children and child parent IDs without duplicates', async () => {
  const { GENRES, matchGenres } = await genres;
  const parent = matchGenres('фонк')[0];
  assert.deepEqual(Object.keys(parent).sort(), ['children', 'id', 'name', 'query']);
  assert.deepEqual(parent.children, GENRES.find(({ id }) => id === 'phonk').children);
  const child = matchGenres('drift')[0];
  assert.deepEqual(child, { id: 'drift-phonk', name: 'Дрифт-фонк', query: 'drift phonk', parentId: 'phonk' });
  const results = matchGenres('phonk');
  assert.equal(new Set(results.map(({ id }) => id)).size, results.length);
  assert.ok(results.every(({ id }) => GENRES.some((parent) => parent.id === id || parent.children.some((child) => child.id === id))));
});

test('empty, invalid and arbitrary text never becomes a recognized genre', async () => {
  const { matchGenres } = await genres;
  for (const query of ['', '   ', '---', '🎵', null, undefined, 42, {}, [], 'some totally unknown genre', 'play phonk please', 'my post punk playlist', 'zzzzzz']) {
    assert.deepEqual(matchGenres(query), [], String(query));
  }
});

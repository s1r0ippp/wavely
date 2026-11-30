const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');

const artists = readFile(path.join(__dirname, 'artists.js'), 'utf8')
  .then((source) => import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`));

test('legacy credits separate commas and explicit featured artists', async () => {
  const { artistCredits } = await artists;
  for (const artist of ['Sewerslvt, Cynthoni', 'Sewerslvt feat. Cynthoni', 'Sewerslvt ft. Cynthoni', 'Sewerslvt featuring Cynthoni', 'Sewerslvt FEAT Cynthoni']) {
    assert.deepEqual(artistCredits({ artist }), [{ name: 'Sewerslvt' }, { name: 'Cynthoni' }]);
  }
  assert.deepEqual(artistCredits({ artist: ' A, B feat. C ft D, A, b ' }).map(({ name }) => name), ['A', 'B', 'C', 'D']);
});

test('ambiguous separators never break band names', async () => {
  const { artistCredits } = await artists;
  for (const name of ['AC/DC', 'Earth Wind & Fire', 'Earth, Wind & Fire', 'Simon & Garfunkel', 'The xx', 'Artist x Guest', 'Артист и Гость']) {
    // A comma is explicit in legacy data; structured metadata disambiguates band names containing commas.
    const track = name.includes(',') ? { artist: name, artists: [{ id: 'band', name }] } : { artist: name };
    assert.deepEqual(artistCredits(track).map((artist) => artist.name), [name]);
  }
});

test('structured metadata takes precedence and retains artist IDs without splitting names', async () => {
  const { artistCredits } = await artists;
  assert.deepEqual(artistCredits({ artist: 'Wrong, Names', artists: [
    null, { id: 'a', name: ' Earth, Wind & Fire ' }, { id: 'b', name: 'AC/DC' },
    { id: 'duplicate', name: 'earth, wind & fire' }, { name: '' }, { name: 42 },
  ] }), [{ id: 'a', name: 'Earth, Wind & Fire' }, { id: 'b', name: 'AC/DC' }]);
  assert.deepEqual(artistCredits({ artist: 'A, B', artists: [{ name: '' }] }), [{ name: 'A' }, { name: 'B' }]);
  for (const track of [null, undefined, {}, { artist: 42 }, { artists: 'bad' }]) assert.deepEqual(artistCredits(track), []);
});

test('credit parts preserve the display string and map individual links to metadata', async () => {
  const { artistCreditParts } = await artists;
  const track = { artist: ' Sewerslvt feat. Cynthoni, Sewerslvt ', artists: [{ id: 's', name: 'Sewerslvt' }, { id: 'c', name: 'Cynthoni' }] };
  const parts = artistCreditParts(track);
  assert.equal(parts.map(({ text }) => text).join(''), track.artist);
  assert.deepEqual(parts.filter(({ artist }) => artist).map(({ artist }) => artist.id), ['s', 'c', 's']);
  assert.equal(artistCreditParts({ artists: [{ id: 'a', name: 'AC/DC' }, { name: 'Guest' }] }).map(({ text }) => text).join(''), 'AC/DC, Guest');
  assert.deepEqual(artistCreditParts({ artist: 'Other band', artists: [{ name: 'Other' }] }), [{ text: 'Other', artist: { name: 'Other' } }, { text: ' band' }]);
  assert.deepEqual(artistCreditParts({ artist: 'ABBA', artists: [{ name: 'A' }] }), [{ text: 'ABBA' }]);
  assert.equal(artistCreditParts({ artist: 'A+B feat. Guest (Live)' }).filter(({ artist }) => artist).length, 2);
});

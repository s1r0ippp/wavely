const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '../App.jsx'), 'utf8');

test('artist routes normalize names and home opens an artist rather than search', () => {
  assert.match(app, /setSelectedArtist\(typeof artist === 'string' \? \{ name: artist \} : artist\)/);
  assert.match(app, /onArtist=\{\(name\) => openArtist\(name\)\}/);
});

test('genre navigation opens immediately without waiting for the network', () => {
  const handler = app.match(/const openGenre = \(genre\) => \{([\s\S]*?)\n  \};/)[1];
  assert.match(handler, /setPage\('genre'\)/);
  assert.doesNotMatch(handler, /await|searchMusic|setIsLoading/);
  const genre = fs.readFileSync(path.join(__dirname, 'GenrePage.jsx'), 'utf8');
  assert.match(genre, /active = false/);
  assert.match(genre, /aria-busy=\{!result\}/);
});

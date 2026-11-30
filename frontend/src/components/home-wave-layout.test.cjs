const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('home wave occupies an inline block between artists and My Wave', () => {
  const home = fs.readFileSync(path.join(__dirname, 'HomePage.jsx'), 'utf8');
  const artists = home.indexOf('title="По исполнителям"');
  const wave = home.indexOf('className="home-wave-block"');
  const action = home.indexOf('my-wave-card');
  assert.ok(artists >= 0 && artists < wave && wave < action);
  assert.match(home, /home-wave-block" aria-hidden="true"/);
  const css = fs.readFileSync(path.join(__dirname, '../index.css'), 'utf8');
  assert.match(css, /\.home-wave-block\s*\{[^}]*position:\s*relative;[^}]*pointer-events:\s*none;/);
  assert.doesNotMatch(css, /\.app-workspace:has\(\.home-page\) > \.wave-canvas-container/);
});

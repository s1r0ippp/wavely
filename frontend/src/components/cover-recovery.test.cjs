const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'Cover.jsx'), 'utf8');

test('cover recovery retains bounded automatic retries and a manual retry control', () => {
  assert.match(source, /attempt < 2/);
  assert.match(source, /1000 : 3000/);
  assert.match(source, /aria-label="Повторить загрузку обложки"/);
  assert.match(source, /setAttempt\(0\)/);
  assert.match(source, /event\.stopPropagation\(\)/);
});

test('Tauri covers fall back to native artwork without applying stale requests', () => {
  assert.match(source, /await window\.api\.artworkPixels\(src\)/);
  assert.match(source, /!mounted\.current \|\| revision !== generation\.current/);
  assert.match(source, /setResolvedSource\(result\.dataUrl\)/);
  assert.match(source, /fallbackPending\.current/);
  assert.match(source, /src=\{resolvedSource\}/);
});

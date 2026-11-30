const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'CacheUsageOrb.jsx'), 'utf8');
const body = source.match(/export function usagePercent\(bytes, limitBytes\) \{([\s\S]*?)\n\}/)[1];
const percent = vm.runInNewContext(`(function(bytes, limitBytes) {${body}})`);

test('cache orb bounds usage and distinguishes missing data from empty cache', () => {
  assert.equal(percent(0, 256), 0);
  assert.equal(percent(64, 256), 25);
  assert.equal(percent(300, 256), 100);
  assert.equal(percent(-1, 256), 0);
  for (const args of [[NaN, 256], [0, 0], [1, Infinity], [undefined, 256]]) assert.equal(percent(...args), null);
});

test('cache orb is theme-aware, accessible and respects reduced motion', () => {
  assert.match(source, /role="progressbar"/);
  assert.match(source, /aria-valuenow=/);
  assert.match(source, /var\(--appearance-accent\)/);
  assert.match(source, /motion-safe:transition/);
  assert.doesNotMatch(source, /animate-spin|requestAnimationFrame|setInterval/);
  assert.match(source, /relative h-20 w-20/);
  assert.match(source, /<g className="cache-orb-points">/);
  const css = fs.readFileSync(path.join(__dirname, '../index.css'), 'utf8');
  assert.match(css, /cache-orb-clockwise 14s linear infinite/);
  assert.match(css, /transform-origin: 60px 60px/);
  assert.match(css, /rotate\(360deg\)/);
});

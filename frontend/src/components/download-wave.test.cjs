const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'DownloadWave.jsx'), 'utf8');
const moduleContext = { exports: {} };
vm.runInNewContext(transformSync(source, { loader: 'jsx', format: 'cjs' }).code, { module: moduleContext, exports: moduleContext.exports });
const { downloadSegments } = moduleContext.exports;

test('only completely ready segments are marked animated', () => {
  const result = downloadSegments([{ status: 'ready' }, { status: 'pending' }, { status: 'failed' }]);
  assert.equal(result[0].ready, true);
  assert.equal(result[1].ready, false);
  assert.equal(result[2].failed, true);
  assert.equal(result[2].ready, false);
});
test('large download lists stay bounded and mixed segments remain still', () => {
  const items = Array.from({ length: 500 }, () => ({ status: 'ready' }));
  items[2] = { status: 'pending' };
  const segments = downloadSegments(items);
  assert.ok(segments.length <= 64);
  assert.equal(segments[0].ready, false);
  assert.equal(downloadSegments([]).length, 0);
});

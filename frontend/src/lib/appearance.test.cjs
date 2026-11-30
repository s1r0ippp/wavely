const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load(saved) {
  const module = { exports: {} };
  const scales = [];
  const source = fs.readFileSync(path.join(__dirname, 'appearance.js'), 'utf8');
  const { code } = transformSync(source, { format: 'cjs' });
  vm.runInNewContext(code, {
    module, exports: module.exports,
    document: { documentElement: { dataset: {} } },
    window: {
      localStorage: { getItem: () => JSON.stringify(saved) },
      api: { setInterfaceScale: (value) => scales.push(value) },
    },
  });
  return { ...module.exports, scales };
}

test('appearance limits saved and new scales to 80–110%', () => {
  const { normalizeAppearance } = load();
  for (const value of [1.11, 1.15, 1.2, 1.3, 2]) {
    assert.equal(normalizeAppearance({ interfaceScale: value }).interfaceScale, 1.1);
  }
  assert.equal(normalizeAppearance({ interfaceScale: 0.5 }).interfaceScale, 0.8);
  assert.equal(normalizeAppearance({ interfaceScale: 1.05 }).interfaceScale, 1.05);
  assert.equal(normalizeAppearance().interfaceScale, 1);
});

test('replaces removed effects with bubbles and accepts all current effects', () => {
  const appearance = load({ environment: 'stars' });
  assert.equal(appearance.readAppearance().environment, 'bubbles');
    assert.equal(appearance.normalizeAppearance({ environment: 'aurora' }).environment, 'bubbles');
  for (const environment of ['off', 'bubbles', 'gold-dust', 'light-rain', 'snow', 'rain', 'fireflies', 'sakura', 'leaves', 'sparks']) {
    assert.equal(appearance.normalizeAppearance({ environment }).environment, environment);
  }
  assert.equal(appearance.normalizeAppearance({ environment: 'unknown' }).environment, 'off');
});

test('startup applies at most 110% even if an older setting contains 130%', () => {
  const appearance = load({ theme: 'gruvbox', interfaceScale: 1.3 });
  assert.equal(appearance.readAppearance().interfaceScale, 1.1);
  assert.equal(appearance.readAppearance().theme, 'gruvbox');
  assert.deepEqual(appearance.scales, [1.1]);
});

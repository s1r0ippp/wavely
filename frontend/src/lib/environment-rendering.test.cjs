const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const path = require('node:path');
const moduleStub = { exports: {} };
const { code } = transformSync(readFileSync(path.join(__dirname, 'environment-rendering.js'), 'utf8'), { format: 'cjs' });
vm.runInNewContext(code, { module: moduleStub, exports: moduleStub.exports, Math, Float32Array });
const { depositSnow, snowHeight, RAIN_LAYERS, panelTopInsets, easeSnow, runoffMotion } = moduleStub.exports;

test('snow grows at the impact and spreads smoothly without removing older deposits', () => {
  const profile = new Float32Array(65);
  assert.equal(snowHeight(profile, 0.3), 0);
  depositSnow(profile, 0.3, 1, 0.06);
  const first = snowHeight(profile, 0.3);
  assert.ok(first > 0);
  assert.ok(snowHeight(profile, 0.32) > snowHeight(profile, 0.45));
  depositSnow(profile, 0.3, 1, 0.06);
  assert.ok(snowHeight(profile, 0.3) > first);
  for (let i = 0; i < 200; i += 1) depositSnow(profile, 0.8, 1, 0.02);
  assert.ok(snowHeight(profile, 0.3) >= first);
});

test('snow saturates below 8px, tapers at panel edges and remains finite outside the panel', () => {
  const profile = new Float32Array(65);
  for (let i = 0; i < 500; i += 1) depositSnow(profile, 0.5, 2, 0.3);
  assert.ok(snowHeight(profile, 0.5) > 7);
  for (let i = 0; i <= 100; i += 1) {
    const height = snowHeight(profile, i / 100);
    assert.ok(height >= 0 && height <= 8);
  }
  for (const edge of [-1, 0, 1, 2]) assert.equal(snowHeight(profile, edge), 0);
  assert.equal(profile.length, 65);
});

test('snow stays on the flat top of rounded panels, including narrow panels', () => {
  assert.deepEqual(Array.from(panelTopInsets(400, 160, '28px', '24px')), [28, 24]);
  assert.deepEqual(Array.from(panelTopInsets(400, 160, '0px', '8px')), [14, 14]);
  assert.deepEqual(Array.from(panelTopInsets(20, 30, '28px', '28px')), [10, 10]);
  assert.deepEqual(Array.from(panelTopInsets(400, 160, '10%', '10%')), [40, 40]);
});

test('snow approaches accumulated deposits gradually independent of frame rate', () => {
  const target = new Float32Array(65).fill(8);
  const fast = new Float32Array(65);
  const slow = new Float32Array(65);
  easeSnow(fast, target, 1 / 60);
  assert.ok(fast[32] > 0 && fast[32] < 0.2);
  for (let i = 1; i < 60; i += 1) easeSnow(fast, target, 1 / 60);
  for (let i = 0; i < 30; i += 1) easeSnow(slow, target, 1 / 30);
  assert.ok(Math.abs(fast[32] - slow[32]) < 0.00001);
  assert.ok(fast[32] < target[32]);
  const before = fast[32];
  easeSnow(fast, target, 0);
  assert.equal(fast[32], before);
});

test('runoff forms at the edge before detaching and accelerating with gravity', () => {
  assert.equal(runoffMotion(0.2).offset, 0);
  assert.ok(runoffMotion(0.2).forming < 1);
  const detached = runoffMotion(0.6);
  const fallen = runoffMotion(0.9);
  assert.equal(detached.forming, 1);
  assert.ok(detached.offset > 0);
  assert.ok(fallen.offset > detached.offset && fallen.velocity > detached.velocity);
});

test('rain depth increases speed, size and brightness from far to near', () => {
  for (let i = 1; i < RAIN_LAYERS.length; i += 1) {
    for (const property of ['speed', 'length', 'width', 'opacity']) {
      assert.ok(RAIN_LAYERS[i][property] > RAIN_LAYERS[i - 1][property]);
    }
  }
});

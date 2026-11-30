const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const path = require('node:path');
const { transformSync } = require('esbuild');
const moduleStub = { exports: {} };
const { code } = transformSync(readFileSync(path.join(__dirname, 'ambient-rendering.js'), 'utf8'), { format: 'cjs' });
vm.runInNewContext(code, { module: moduleStub, exports: moduleStub.exports, Math, Float32Array });
const helpers = moduleStub.exports;
const { AMBIENT_LAYERS, ambientParticleCount, foliageBounce, foliageFade,
  flatPanelContains, createAmbientSprites, createAmbientRenderer } = helpers;
const PRESETS = ['bubbles', 'gold-dust', 'light-rain', 'fireflies', 'sakura', 'leaves', 'sparks'];

function mockCanvas() {
  const calls = [];
  const canvas = { width: 0, height: 0 };
  const ctx = { calls, canvas };
  for (const name of ['fillRect', 'clearRect', 'beginPath', 'moveTo', 'lineTo', 'bezierCurveTo',
    'quadraticCurveTo', 'closePath', 'fill', 'stroke', 'save', 'restore', 'translate',
    'rotate', 'scale', 'drawImage', 'rect', 'clip', 'arc']) {
    ctx[name] = (...args) => calls.push([name, ...args]);
  }
  for (const name of ['createLinearGradient', 'createRadialGradient']) {
    ctx[name] = (...args) => {
      calls.push([name, ...args]);
      return { addColorStop: (...stop) => calls.push(['stop', ...stop]) };
    };
  }
  Object.defineProperty(ctx, 'filter', { set() { assert.fail('ambient sprites must not use filters'); } });
  Object.defineProperty(ctx, 'shadowBlur', { set() { assert.fail('ambient sprites must not use shadows'); } });
  canvas.getContext = () => ctx;
  return canvas;
}
const panel = () => ({ element: {}, left: 20, right: 380, top: 120, insetLeft: 24, insetRight: 24 });

test('component registers all ambient presets without audio analysis or a separate renderer', () => {
  const source = readFileSync(path.join(__dirname, '../components/EnvironmentEffects.jsx'), 'utf8');
  for (const preset of PRESETS) assert.ok(source.includes(`'${preset}'`));
  assert.ok(!/getByteFrequencyData|analyser|readBass/.test(source));
  assert.match(source, /const count = ambient \? 0 : 90/);
  assert.match(source, /motion\.matches \? 0\.12 : independentMotion \|\| playbackRef\.current\.isPlaying/);
  transformSync(source, { loader: 'jsx', format: 'cjs' });
});

test('all ambient presets have bounded counts and three ordered depth layers', () => {
  for (const preset of PRESETS) {
    for (const intensity of [-100, 0.25, 1, 2, 100, NaN, Infinity]) {
      const count = ambientParticleCount(preset, intensity);
      assert.ok(Number.isInteger(count) && count > 0 && count <= helpers.MAX_AMBIENT_PARTICLES);
    }
  }
  assert.equal(AMBIENT_LAYERS.length, 3);
  for (let i = 1; i < 3; i += 1) {
    for (const key of ['speed', 'scale', 'opacity']) assert.ok(AMBIENT_LAYERS[i][key] > AMBIENT_LAYERS[i - 1][key]);
  }
});


test('foliage bounces briefly, decays at four seconds and respects rounded shoulders', () => {
  assert.equal(foliageBounce(0), 0);
  assert.ok(foliageBounce(0.1) > foliageBounce(0.5));
  assert.equal(foliageBounce(1), 0);
  assert.equal(foliageFade(0), 1);
  assert.ok(foliageFade(3.5) > 0 && foliageFade(3.5) < 1);
  assert.equal(foliageFade(4), 0);
  assert.equal(foliageFade(100), 0);
  const surface = panel();
  assert.equal(flatPanelContains(surface, 30), false);
  assert.equal(flatPanelContains(surface, 45, 5), false);
  assert.equal(flatPanelContains(surface, 100, 5), true);
  assert.equal(flatPanelContains(surface, 370), false);
});

test('sprites cache warm glows, a short trail, Bezier petals, gradient folds and leaf veins', () => {
  const sprites = createAmbientSprites(mockCanvas);
  const petal = sprites.sakura[0].getContext();
  assert.equal(petal.calls.filter(([name]) => name === 'bezierCurveTo').length, 3);
  assert.ok(petal.calls.some(([name, position]) => name === 'stop' && position === 0.53));
  assert.equal(sprites.leaves.length, 3);
  for (const leaf of sprites.leaves) {
    assert.equal(leaf.getContext().calls.filter(([name]) => name === 'bezierCurveTo').length, 2);
    assert.equal(leaf.getContext().calls.filter(([name]) => name === 'lineTo').length, 8);
  }
  assert.ok(sprites.firefly.getContext().calls.some((call) => call[0] === 'stop' && call[2] === '#e5ff81'));
  assert.ok(sprites.ember.getContext().calls.some((call) => call[0] === 'stop' && call[2] === '#ffd47b'));
  assert.equal(sprites.trail.width, 64);
  assert.equal(sprites.trail.height, 16);
});

test('new sprites distinguish thin round films, warm motes and teal/purple vertical dashes', () => {
  const sprites = createAmbientSprites(mockCanvas);
  const arcs = sprites.bubble.getContext().calls.filter(([name]) => name === 'arc');
  assert.equal(sprites.bubble.width, sprites.bubble.height);
  assert.equal(arcs.length, 4);
  assert.equal(arcs.filter((call) => call[5] === Math.PI * 2).length, 2);
  assert.ok(arcs.slice(2).every((call) => call[5] - call[4] < Math.PI));
  const stops = (sprite) => sprite.getContext().calls.filter(([name]) => name === 'stop').map((call) => call[2]);
  assert.ok(stops(sprites.bubble).includes('rgba(244,204,255,0.9)'));
  assert.ok(stops(sprites.bubble).includes('rgba(160,244,236,0.65)'));
  assert.ok(stops(sprites.gold).includes('#fff3c4'));
  assert.notEqual(sprites.gold, sprites.ember);
  assert.equal(sprites.goldTrail.width, 32);
  assert.equal(sprites.lightRain.length, 2);
  for (const [index, sprite] of sprites.lightRain.entries()) {
    assert.ok(sprite.height > sprite.width * 3);
    assert.ok(stops(sprite).some((color) => color.includes(index ? '195,153,249' : '110,239,218')));
    assert.ok(sprite.getContext().calls.some((call) => call[0] === 'fillRect' && call[3] === 2 && call[4] === 48));
    assert.ok(!sprite.getContext().calls.some(([name]) => name === 'arc'));
  }
});

test('ambient pools and sprite allocations remain fixed through repeated frames and intensity changes', () => {
  for (const preset of PRESETS) {
    let allocations = 0;
    const renderer = createAmbientRenderer(preset, () => { allocations += 1; return mockCanvas(); }, () => 0.5);
    const initialAllocations = allocations;
    const identities = renderer.particles.slice();
    const ctx = mockCanvas().getContext();
    const decor = mockCanvas().getContext();
    const surface = panel();
    renderer.setPanels([surface]);
    for (let i = 0; i < 150; i += 1) {
      renderer.draw(ctx, decor, 400, 240, 0.05, 0.05, i / 20, i % 2 ? 2 : 0.25);
      assert.ok(!ctx.calls.some(([name]) => /Gradient|arc|fillRect/.test(name)));
      assert.ok(!decor.calls.some(([name]) => /Gradient|arc|fillRect/.test(name)));
      ctx.calls.length = 0;
      decor.calls.length = 0;
    }
    assert.equal(allocations, initialAllocations);
    assert.equal(renderer.particles.length, helpers.MAX_AMBIENT_PARTICLES);
    assert.equal(renderer.settled.length, helpers.MAX_AMBIENT_SETTLED);
    assert.equal(renderer.flashes.length, helpers.MAX_AMBIENT_FLASHES);
    renderer.particles.forEach((p, i) => {
      assert.equal(p, identities[i]);
      assert.equal(p.layer, i % 3);
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
    });
    for (const pool of [renderer.settled, renderer.flashes]) {
      pool[0].active = true;
      pool[0].panel = surface.element;
    }
    renderer.particles[0].rest = surface.element;
    renderer.setPanels([]);
    assert.equal(renderer.settled.some((p) => p.active), false);
    assert.equal(renderer.flashes.some((p) => p.active), false);
    assert.equal(renderer.particles[0].rest, null);
  }
});

test('new effects move in distinct directions, recycle in place and never leave wet contacts', () => {
  for (const preset of PRESETS.slice(0, 3)) {
    const renderer = createAmbientRenderer(preset, mockCanvas, () => 0.5);
    const ctx = mockCanvas().getContext();
    const decor = mockCanvas().getContext();
    renderer.setPanels([panel()]);
    renderer.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
    const p = renderer.particles[0];
    p.x = 100;
    p.y = preset === 'light-rain' ? 119 : 121;
    p.age = 2;
    p.seed = 0;
    p.trailX = p.x - 100;
    p.trailY = p.y;
    const oldY = p.y;
    ctx.calls.length = 0;
    renderer.draw(ctx, decor, 400, 240, 0.1, 0.1, 0, 1);
    if (preset === 'bubbles') assert.ok(p.y < oldY);
    if (preset === 'light-rain') {
      assert.ok(p.y > oldY && p.x - 100 < 1);
      assert.ok(!ctx.calls.some(([name]) => name === 'rotate'));
    }
    if (preset === 'gold-dust') {
      assert.ok(Math.abs(p.y - oldY) < 1 && Math.abs(p.x - 100) < 1);
      const tail = ctx.calls.find(([name]) => name === 'drawImage');
      assert.ok(tail[4] <= 6);
    }
    assert.equal(renderer.settled.some((item) => item.active), false);
    assert.equal(renderer.flashes.some((item) => item.active), false);
    assert.equal(decor.calls.length, 0);
    p.y = preset === 'bubbles' ? -100 : 340;
    renderer.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
    assert.equal(renderer.particles[0], p);
    assert.equal(p.age, 0);
    assert.equal(p.y, preset === 'bubbles' ? 264 : preset === 'light-rain' ? -16 : 120);
    if (preset !== 'light-rain') {
      p.age = p.life + 1;
      renderer.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
      assert.equal(p.age, 0);
    }
  }
});

test('new effects fade and twinkle using cached images without deforming bubbles', () => {
  for (const preset of PRESETS.slice(0, 3)) {
    const renderer = createAmbientRenderer(preset, mockCanvas, () => 0.5);
    const ctx = mockCanvas().getContext();
    const decor = mockCanvas().getContext();
    const alphas = [];
    Object.defineProperty(ctx, 'globalAlpha', { set(value) { alphas.push(value); } });
    renderer.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
    assert.equal(alphas[0], 0);
    const p = renderer.particles[0];
    p.age = 2;
    p.seed = 0;
    alphas.length = 0;
    ctx.calls.length = 0;
    renderer.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
    const visibleAlpha = alphas[0];
    assert.ok(visibleAlpha > 0);
    if (preset === 'bubbles') {
      assert.ok(!ctx.calls.some(([name]) => name === 'scale'));
      for (const call of ctx.calls.filter(([name]) => name === 'drawImage')) assert.equal(call[4], call[5]);
    }
    alphas.length = 0;
    renderer.draw(ctx, decor, 400, 240, 0, 0, Math.PI / 3, 1);
    if (preset === 'gold-dust') assert.ok(alphas[0] > visibleAlpha);
    if (preset !== 'light-rain') {
      p.age = p.life - 0.01;
      alphas.length = 0;
      renderer.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
      assert.ok(alphas[0] < visibleAlpha * 0.02);
    }
  }
});

test('foliage contacts settle once on flat tops then expire without accumulating', () => {
  const renderer = createAmbientRenderer('sakura', mockCanvas, () => 0.5);
  const ctx = mockCanvas().getContext();
  const decor = mockCanvas().getContext();
  const surface = panel();
  renderer.setPanels([surface]);
  renderer.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
  // Keep the deterministic spawn of other particles away from this contact.
  for (const particle of renderer.particles) particle.y = 20;
  const p = renderer.particles[0];
  p.x = 100;
  p.y = 119.9;
  renderer.draw(ctx, decor, 400, 240, 0.1, 0.1, 0.1, 1);
  assert.equal(renderer.settled.filter((item) => item.active).length, 1);
  const item = renderer.settled.find((candidate) => candidate.active);
  item.age = 3.99;
  renderer.draw(ctx, decor, 400, 240, 0.02, 0, 0.1, 1);
  assert.equal(item.active, false);
  p.x = 30;
  p.y = 119.9;
  renderer.draw(ctx, decor, 400, 240, 0.1, 0.1, 0.1, 1);
  assert.equal(renderer.settled.some((candidate) => candidate.active), false);
});

test('fireflies briefly rest on flat tops and sparks flash on crossing a surface', () => {
  const surface = panel();
  const ctx = mockCanvas().getContext();
  const decor = mockCanvas().getContext();
  const fireflies = createAmbientRenderer('fireflies', mockCanvas, () => 0.5);
  fireflies.setPanels([surface]);
  fireflies.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
  const fly = fireflies.particles[0];
  fly.x = 100;
  fly.y = 119;
  fly.age = 3;
  fireflies.draw(ctx, decor, 400, 240, 0.1, 0, 0, 1);
  assert.equal(fly.rest, surface.element);
  fireflies.draw(ctx, decor, 400, 240, 1.5, 0, 0, 1);
  assert.equal(fly.rest, null);
  assert.ok(fly.y < surface.top - 5);
  const sparks = createAmbientRenderer('sparks', mockCanvas, () => 0.5);
  sparks.setPanels([surface]);
  sparks.draw(ctx, decor, 400, 240, 0, 0, 0, 1);
  sparks.particles[0].x = 100;
  sparks.particles[0].y = 121;
  sparks.draw(ctx, decor, 400, 240, 0.1, 0.1, 0, 1);
  assert.ok(sparks.flashes.some((item) => item.active));
  sparks.draw(ctx, decor, 400, 240, 0.3, 0, 0, 1);
  assert.equal(sparks.flashes.some((item) => item.active), false);
});

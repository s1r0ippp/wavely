const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function setup() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'playback-load.js'), 'utf8').replace(/^export /gm, ''), context);
  return context.prefetchTrack;
}

test('deduplicates pending and recently queued disk downloads, then allows expiry', async () => {
  const prefetch = setup();
  const entries = new Map();
  let resolve;
  let calls = 0;
  const send = () => { calls++; return new Promise((done) => { resolve = done; }); };
  const pending = prefetch(entries, 'a', {}, send, 0);
  prefetch(entries, 'a', {}, send, 999999);
  assert.equal(calls, 1);
  resolve({ ok: true });
  await pending;
  prefetch(entries, 'a', {}, send, 1000);
  assert.equal(calls, 1);
  prefetch(entries, 'a', {}, send, 300001);
  assert.equal(calls, 2);
});

test('rejections, synchronous throws and unsuccessful IPC cool down before retry', async () => {
  for (const send of [() => Promise.reject(new Error('offline')), () => { throw Error('offline'); }, () => ({ ok: false })]) {
    const prefetch = setup();
    const entries = new Map();
    await prefetch(entries, 'a', {}, send, 0);
    let calls = 0;
    const retry = () => { calls++; return { ok: true }; };
    await prefetch(entries, 'a', {}, retry, 1);
    assert.equal(calls, 0);
    await prefetch(entries, 'a', {}, retry, 30000);
    assert.equal(calls, 1);
  }
});

test('bounded eviction retains recent entries instead of clearing every key', async () => {
  const prefetch = setup();
  const entries = new Map();
  const send = () => ({ ok: true });
  for (let i = 0; i < 65; i++) await prefetch(entries, String(i), {}, send, i);
  assert.equal(entries.size, 64);
  assert.equal(entries.has('0'), false);
  assert.equal(entries.has('64'), true);
});

test('old completion cannot overwrite an invalidated replacement', async () => {
  const prefetch = setup();
  const entries = new Map();
  let finish;
  const old = prefetch(entries, 'a', {}, () => new Promise((resolve) => { finish = resolve; }), 0);
  entries.delete('a');
  await prefetch(entries, 'a', {}, () => ({ ok: true }), 1);
  const replacement = entries.get('a');
  finish({ ok: false });
  await old;
  assert.equal(entries.get('a'), replacement);
  assert.equal(replacement.failed, false);
});

test('does not issue IPC for unsupported or local tracks', () => {
  const prefetch = setup();
  for (const track of [null, { source: 'local' }, { source: 'soundcloud' }]) {
    prefetch(new Map(), 'a', track, () => assert.fail('unnecessary IPC'));
  }
});

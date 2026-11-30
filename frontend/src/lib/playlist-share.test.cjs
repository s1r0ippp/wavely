const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFile(path.join(__dirname, 'playlist-share.js'), 'utf8');
const modulePromise = source.then((text) => import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`));
const track = { id: 'abc123', source: 'spotify', title: 'Song', artist: 'Artist', duration: 123.5 };
const playlist = { title: 'Favorites', tracks: [track], cover: 'https://example.com/art.jpg' };
const envelope = (changes = {}) => JSON.stringify({ format: 'wavely-playlist', version: 1, ...playlist, ...changes });

test('round trips only whitelisted metadata, preserving order and duplicates', async () => {
  const { encodePlaylist, decodePlaylist } = await modulePromise;
  const dirty = { ...track, album: 'Album', ytId: 'dQw4w9WgXcQ', streamUrl: 'secret', cookies: 'secret', path: 'C:\\private.mp3' };
  const input = { ...playlist, tracks: [dirty, dirty], provider: 'spotify', token: 'secret' };
  const encoded = encodePlaylist(input);
  assert.equal(encoded.includes('secret'), false);
  assert.equal(encoded.includes('private'), false);
  const decoded = decodePlaylist(encoded);
  assert.deepEqual(Object.keys(decoded), ['title', 'tracks', 'cover', 'provider']);
  assert.equal(decoded.provider, 'custom');
  assert.equal(decoded.tracks.length, 2);
  assert.deepEqual(decoded.tracks[0], { ...track, album: 'Album', cover: '', ytId: 'dQw4w9WgXcQ' });
  assert.equal(input.tracks[0].streamUrl, 'secret');
  const data = JSON.parse(encoded);
  assert.equal(data.format, 'wavely-playlist');
  assert.equal(data.version, 1);
});

test('supports exactly the source whitelist and validates both YouTube ID fields', async () => {
  const { encodePlaylist, decodePlaylist } = await modulePromise;
  for (const source of ['youtube', 'spotify', 'deezer', 'public-vk', 'vk', 'unknown']) {
    const id = source === 'youtube' ? 'dQw4w9WgXcQ' : 'public-vk:-7_12';
    assert.equal(decodePlaylist(encodePlaylist({ ...playlist, tracks: [{ ...track, id, source }] })).tracks[0].source, source);
  }
  for (const changes of [{ source: 'local' }, { source: null }, { source: {} }, { source: 'youtube' }, { ytId: '' }, { ytId: '1234567890!' }, { ytId: 123 }, { ytId: null }]) {
    assert.throws(() => encodePlaylist({ ...playlist, tracks: [{ ...track, ...changes }] }));
    assert.throws(() => decodePlaylist(envelope({ tracks: [{ ...track, ...changes }] })));
  }
});

test('rejects malformed schemas, invalid types and unsupported versions', async () => {
  const { decodePlaylist, encodePlaylist } = await modulePromise;
  for (const text of ['null', '[]', '{}', 'false', 'not json', '(() => {})()', envelope({ version: '1' }), envelope({ version: 2 }), envelope({ format: 'other' })]) {
    assert.throws(() => decodePlaylist(text));
  }
  assert.throws(() => decodePlaylist({}));
  for (const changes of [{ title: '' }, { title: 3 }, { title: 'x'.repeat(301) }, { tracks: {} }, { tracks: [null] }, { tracks: [[]] }]) {
    assert.throws(() => encodePlaylist({ ...playlist, ...changes }));
    assert.throws(() => decodePlaylist(envelope(changes)));
  }
  for (const changes of [
    { id: '' }, { id: 'x'.repeat(257) }, { id: 'C:\\secret.mp3' }, { id: '/tmp/song' }, { id: '../song' }, { id: 'https://host/song' },
    { title: 'x'.repeat(501) }, { title: 'bad\nvalue' }, { artist: [] }, { album: 'x'.repeat(501) },
    { duration: -1 }, { duration: '123' }, { duration: null }, { duration: 604801 },
  ]) {
    assert.throws(() => encodePlaylist({ ...playlist, tracks: [{ ...track, ...changes }] }));
    assert.throws(() => decodePlaylist(envelope({ tracks: [{ ...track, ...changes }] })));
  }
  for (const duration of [NaN, Infinity, -Infinity]) {
    assert.throws(() => encodePlaylist({ ...playlist, tracks: [{ ...track, duration }] }));
  }
});

test('allows only credential-free HTTPS artwork at playlist and track level', async () => {
  const { encodePlaylist, decodePlaylist } = await modulePromise;
  for (const cover of ['http://example.com/a', 'file:///secret', 'data:image/png;base64,abc', 'javascript:alert(1)', '//example.com/a', 'https://user:pass@example.com/a', 'https://user@example.com/a', 'https://example.com/ a', 'https://example.com\\a', 'https://example.com/' + 'a'.repeat(2048), null, 42]) {
    for (const changes of [{ cover }, { tracks: [{ ...track, cover }] }]) {
      assert.throws(() => encodePlaylist({ ...playlist, ...changes }));
      assert.throws(() => decodePlaylist(envelope(changes)));
    }
  }
  assert.equal(decodePlaylist(envelope({ cover: '' })).cover, '');
});

test('enforces track count and UTF-8 byte limits in both directions', async () => {
  const { encodePlaylist, decodePlaylist } = await modulePromise;
  const tracks = Array.from({ length: 500 }, () => ({ ...track }));
  assert.equal(decodePlaylist(encodePlaylist({ ...playlist, tracks })).tracks.length, 500);
  assert.deepEqual(decodePlaylist(encodePlaylist({ title: 'Empty', tracks: [] })).tracks, []);
  assert.throws(() => encodePlaylist({ ...playlist, tracks: [...tracks, track] }));
  assert.throws(() => decodePlaylist(envelope({ tracks: [...tracks, track] })));
  const base = envelope();
  assert.equal(decodePlaylist(base + ' '.repeat(2 * 1024 * 1024 - Buffer.byteLength(base))).title, playlist.title);
  assert.throws(() => decodePlaylist(base + ' '.repeat(2 * 1024 * 1024 - Buffer.byteLength(base) + 1)), /2 MB/);
  assert.throws(() => decodePlaylist(JSON.stringify({ ignored: '😀'.repeat(600000) })), /2 MB/);
  const large = tracks.map((t) => ({ ...t, title: '界'.repeat(500), artist: '界'.repeat(500), album: '界'.repeat(500) }));
  assert.throws(() => encodePlaylist({ ...playlist, tracks: large }), /2 MB/);
});

test('ignores untrusted keys without executing code or polluting prototypes', async () => {
  const { decodePlaylist } = await modulePromise;
  const text = envelope({ provider: 'youtube', streamUrl: 'secret', code: 'throw new Error("executed")', tracks: [{ ...track, cookies: 'secret', constructor: { prototype: { polluted: true } } }] });
  const decoded = decodePlaylist(text.replace('"version":1', '"version":1,"__proto__":{"polluted":true}'));
  assert.equal(decoded.provider, 'custom');
  assert.equal(decoded.streamUrl, undefined);
  assert.equal(decoded.tracks[0].cookies, undefined);
  assert.equal(Object.hasOwn(decoded.tracks[0], 'constructor'), false);
  assert.equal({}.polluted, undefined);
});

test('downloads a JSON Blob with a safe filename and delayed URL cleanup, even on click failure', async () => {
  const text = await source;
  for (const [title, filename] of [['../Bad:<Name>?', '_Bad__Name__.wavely.json'], ['CON', 'playlist.wavely.json'], ['...', 'playlist.wavely.json'], ['Good', 'Good.wavely.json']]) {
    const calls = [];
    let link;
    let blob;
    const context = vm.createContext({
      TextEncoder, Blob,
      URL: class extends URL {
        static createObjectURL(value) { blob = value; return 'blob:test'; }
        static revokeObjectURL(value) { calls.push(value); }
      },
      document: { createElement(tag) { assert.equal(tag, 'a'); link = { click() { calls.push('click'); } }; return link; } },
      setTimeout(fn, delay) { assert.equal(delay, 1000); calls.push(fn); },
    });
    vm.runInContext(text.replace(/export function /g, 'function '), context);
    context.downloadPlaylist({ ...playlist, title });
    assert.equal(link.download, filename);
    assert.equal(link.href, 'blob:test');
    assert.equal(blob.type, 'application/json;charset=utf-8');
    assert.equal(JSON.parse(await blob.text()).format, 'wavely-playlist');
    assert.equal(calls[0], 'click');
    calls[1]();
    assert.equal(calls[2], 'blob:test');
    calls.length = 0;
    context.document.createElement = () => ({ click() { throw new Error('blocked'); } });
    assert.throws(() => context.downloadPlaylist(playlist), /blocked/);
    calls[0]();
    assert.equal(calls[1], 'blob:test');
  }
});

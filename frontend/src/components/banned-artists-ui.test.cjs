const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load(filename) {
  const module = { exports: {} };
  const jsx = (type, props) => ({ type, props });
  const icons = Object.fromEntries(['IconClose', 'IconHeart', 'IconPlaylistAdd', 'IconPlus', 'IconRefresh', 'IconTrash'].map((name) => [name, name]));
  const imports = {
    react: { useId: () => 'banned-artists', useState: (initial) => [initial, () => {}] },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    './Icons': icons,
  };
  const { code } = transformSync(readFileSync(path.join(__dirname, filename), 'utf8'), {
    loader: 'jsx', format: 'cjs', jsx: 'automatic',
  });
  vm.runInNewContext(code, {
    module, exports: module.exports, window: { innerWidth: 1024, innerHeight: 768 },
    require: (name) => { assert.ok(name in imports, `Unexpected import: ${name}`); return imports[name]; },
  });
  return module.exports.default;
}

function nodes(node) {
  return !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}

const TrackMenu = load('TrackMenu.jsx');
const Settings = load('BannedArtistsSettings.jsx');
const menuProps = { x: 20, y: 20, track: { title: 'Song', artist: 'Exact Artist feat. Guest' }, playlists: [] };
const banButton = (tree) => nodes(tree).find((node) => node.type === 'button' && node.props['aria-label']?.includes('исполнителя:'));

test('artist ban action is opt-in and preserves legacy dislike action', () => {
  const legacy = () => {};
  const tree = TrackMenu({ ...menuProps, onToggleDislike: legacy });
  assert.equal(banButton(tree), undefined);
  assert.ok(nodes(tree).some((node) => node.type === 'button' && node.props.children?.includes('Не рекомендовать трек и исполнителя')));
});

test('artist ban action labels both states and invokes callback before close', () => {
  for (const artistBanned of [false, true]) {
    const calls = [];
    const tree = TrackMenu({ ...menuProps, artistBanned,
      onToggleArtistBan: (...args) => calls.push(['toggle', ...args]), onClose: () => calls.push(['close']),
    });
    const button = banButton(tree);
    const label = artistBanned ? 'Разблокировать исполнителя' : 'Заблокировать исполнителя';
    assert.equal(button.props['aria-label'], `${label}: ${menuProps.track.artist}`);
    assert.ok(nodes(button).some((node) => node.type === (artistBanned ? 'IconRefresh' : 'IconClose')));
    const name = nodes(button).find((node) => node.props.title === menuProps.track.artist);
    assert.equal(name.props.children, menuProps.track.artist);
    assert.match(name.props.className, /truncate/);
    button.props.onClick();
    assert.deepEqual(calls, [['toggle'], ['close']]);
  }
});

test('settings render a helpful empty state without unban controls', () => {
  const tree = nodes(Settings({}));
  assert.ok(tree.some((node) => node.type === 'h2' && node.props.children === 'Заблокированные исполнители'));
  assert.ok(tree.some((node) => node.props['aria-label'] === 'Заблокировано исполнителей: 0'));
  assert.ok(tree.some((node) => typeof node.props.children === 'string' && node.props.children.startsWith('Пока нет')));
  assert.equal(tree.filter((node) => node.type === 'button').length, 0);
});

test('settings only unban the selected exact name and remain controlled', () => {
  const artists = [{ name: 'Artist', bannedAt: 123 }, { name: 'Artist feat. Guest', bannedAt: 456 }];
  const calls = [];
  const tree = nodes(Settings({ artists, onUnban: (name) => calls.push(name) }));
  const buttons = tree.filter((node) => node.type === 'button');
  assert.equal(buttons.length, 2);
  assert.ok(tree.some((node) => node.props['aria-label'] === 'Заблокировано исполнителей: 2'));
  assert.equal(buttons[1].props['aria-label'], 'Разблокировать исполнителя: Artist feat. Guest');
  buttons[1].props.onClick();
  assert.deepEqual(calls, ['Artist feat. Guest']);
  assert.equal(artists.length, 2);
  assert.ok(nodes(Settings({ artists })).filter((node) => node.type === 'button').every((node) => node.props.disabled));
});

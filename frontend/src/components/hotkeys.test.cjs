const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function mount() {
  const storage = new Map();
  const events = [];
  let writes = 0;
  let failStorage = false;
  const window = {
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        if (failStorage) throw new Error('Storage unavailable');
        writes += 1;
        storage.set(key, value);
      },
    },
    dispatchEvent: (event) => events.push(event),
  };
  const load = (filename, imports = {}) => {
    const module = { exports: {} };
    const { code } = transformSync(readFileSync(filename, 'utf8'), {
      loader: filename.endsWith('.jsx') ? 'jsx' : 'js', format: 'cjs', jsx: 'automatic',
    });
    vm.runInNewContext(code, {
      module, exports: module.exports, window,
      CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
      require: (name) => {
        assert.ok(name in imports, `Unexpected import: ${name}`);
        return imports[name];
      },
    });
    return module.exports;
  };
  const helpers = load(path.join(__dirname, '../lib/hotkeys.js'));
  const states = [];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const Component = load(path.join(__dirname, 'HotkeySettings.jsx'), {
    '../lib/hotkeys': helpers,
    react: {
      useId: () => 'hotkeys',
      useEffect: () => {},
      useState: (initial) => {
        const slot = cursor++;
        if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial;
        return [states[slot], (next) => { states[slot] = typeof next === 'function' ? next(states[slot]) : next; }];
      },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
  }).default;
  const nodes = (node) => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
  const render = () => { cursor = 0; return nodes(Component()); };
  const input = (action) => render().find((node) => node.props.id === `hotkeys-${action}`);
  const click = (label) => {
    const button = render().find((node) => node.type === 'button' && node.props.children === label);
    if (!button.props.disabled) button.props.onClick();
  };
  const key = (action, values) => {
    const event = {
      key: '', code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
      prevented: false, stopped: false, blurred: false,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
      ...values,
    };
    event.currentTarget = { blur: () => { event.blurred = true; input(action).props.onBlur(); } };
    input(action).props.onFocus();
    input(action).props.onKeyDown(event);
    return event;
  };
  return {
    helpers, render, input, click, key, events,
    get writes() { return writes; },
    failStorage: () => { failStorage = true; },
  };
}

test('unbound actions persist and do not restore defaults or match keys', () => {
  const { helpers } = mount();
  const bindings = { ...helpers.DEFAULT_HOTKEYS, stop: '', next: '' };
  assert.equal(helpers.validateHotkeys(bindings), '');
  helpers.saveHotkeys(bindings);
  assert.equal(helpers.readHotkeys().stop, '');
  assert.equal(helpers.readHotkeys().next, '');
  assert.equal(helpers.readHotkeys().previous, helpers.DEFAULT_HOTKEYS.previous);
  assert.equal(helpers.matchHotkey({ key: ' ', code: 'Space', ctrlKey: true }, ''), false);
});

test('Delete clears a binding and clear-all applies only after saving', () => {
  const ui = mount();
  ui.key('stop', { key: 'Delete', code: 'Delete' });
  assert.equal(ui.input('stop').props.value, '');
  assert.equal(ui.writes, 0);
  ui.click('Сохранить');
  assert.equal(ui.helpers.readHotkeys().stop, '');
  ui.click('Снять все');
  assert.ok(Object.values(ui.helpers.readHotkeys()).some(Boolean));
  ui.click('Сохранить');
  assert.ok(Object.values(ui.helpers.readHotkeys()).every((binding) => binding === ''));
  assert.equal(ui.helpers.validateHotkeys(ui.helpers.readHotkeys()), '');
  ui.click('Сбросить к стандартным');
  assert.equal(ui.helpers.readHotkeys().stop, ui.helpers.DEFAULT_HOTKEYS.stop);
});

test('Ctrl+Space toggles playback twice without clearing the current audio source', () => {
  const { helpers } = mount();
  const source = readFileSync(path.join(__dirname, '../hooks/useGlobalShortcuts.js'), 'utf8');
  const handler = source.match(/const onKeyDown = \(event\) => \{([\s\S]*?)\n    \};/);
  assert.ok(handler, 'App keyboard handler exists');
  const media = { src: 'http://localhost/audio/current', paused: false, currentTime: 42 };
  let prevented = 0;
  const onKeyDown = vm.runInNewContext(`(event) => {${handler[1]}\n}`, {
    HTMLElement: class {},
    latest: { current: { hotkeys: helpers.DEFAULT_HOTKEYS } },
    failed: { current: new Set(['stop']) },
    matchHotkey: helpers.matchHotkey,
    execute: (action) => { assert.equal(action, 'stop'); media.paused = !media.paused; },
    stop: () => { throw new Error('Pause must not unload the track'); },
  });
  const event = { key: ' ', code: 'Space', ctrlKey: true, preventDefault: () => { prevented += 1; } };
  onKeyDown(event);
  assert.equal(media.paused, true);
  onKeyDown(event);
  assert.equal(media.paused, false);
  assert.equal(media.src, 'http://localhost/audio/current');
  assert.equal(media.currentTime, 42);
  onKeyDown({ ...event, repeat: true });
  assert.equal(media.paused, false);
  assert.equal(prevented, 2);
});

test('registered global shortcuts execute once and do not duplicate local keydown', async () => {
  const { helpers } = mount();
  const effects = [];
  const listeners = new Map();
  let callback;
  let toggles = 0;
  const window = {
    api: {
      configureShortcuts: async () => ({ ok: true, failed: [] }),
      onShortcut: (fn) => { callback = fn; return () => { callback = null; }; },
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    dispatchEvent: () => {},
  };
  const module = { exports: {} };
  const { code } = transformSync(readFileSync(path.join(__dirname, '../hooks/useGlobalShortcuts.js'), 'utf8'), { format: 'cjs' });
  vm.runInNewContext(code, {
    module, exports: module.exports, window, document: { activeElement: null },
    HTMLElement: class {}, CustomEvent: class {}, setTimeout, clearTimeout,
    require: (name) => name === 'react' ? { useRef: (current) => ({ current }), useEffect: (fn) => effects.push(fn) } : helpers,
  });
  module.exports.default({
    hotkeys: helpers.DEFAULT_HOTKEYS, audio: { volume: 0.5 }, track: {}, repeat: 'off',
    togglePlayback: () => { toggles += 1; },
  });
  const cleanups = effects.slice(0, 2).map((effect) => effect());
  await Promise.resolve();
  const event = { key: ' ', code: 'Space', ctrlKey: true, preventDefault() {} };
  callback({ action: 'stop', background: false });
  listeners.get('keydown')(event);
  assert.equal(toggles, 1);
  callback({ action: 'stop', background: true });
  assert.equal(toggles, 2);
  cleanups.forEach((cleanup) => cleanup?.());
  assert.equal(callback, null);
  assert.equal(listeners.size, 0);
});

test('like and seek shortcuts stay inside the track bounds', async () => {
  const { helpers } = mount();
  for (const action of ['like', 'seekForward', 'seekBack']) {
    assert.ok(helpers.DEFAULT_HOTKEYS[action], `${action} has a default binding`);
    assert.ok(helpers.HOTKEY_LABELS[action], `${action} has a label`);
  }
  const effects = [];
  const listeners = new Map();
  let callback;
  let likes = 0;
  const seeks = [];
  const window = {
    api: {
      configureShortcuts: async () => ({ ok: true, failed: [] }),
      onShortcut: (fn) => { callback = fn; return () => { callback = null; }; },
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    dispatchEvent: () => {},
  };
  const audio = { volume: 0.5, currentTime: 95, duration: 100, seek: (value) => seeks.push(value) };
  const module = { exports: {} };
  const { code } = transformSync(readFileSync(path.join(__dirname, '../hooks/useGlobalShortcuts.js'), 'utf8'), { format: 'cjs' });
  vm.runInNewContext(code, {
    module, exports: module.exports, window, document: { activeElement: null },
    HTMLElement: class {}, CustomEvent: class {}, setTimeout, clearTimeout,
    require: (name) => name === 'react' ? { useRef: (current) => ({ current }), useEffect: (fn) => effects.push(fn) } : helpers,
  });
  module.exports.default({
    hotkeys: helpers.DEFAULT_HOTKEYS, audio, track: {}, repeat: 'off',
    toggleLike: () => { likes += 1; },
  });
  effects.slice(0, 2).map((effect) => effect());
  await Promise.resolve();
  callback({ action: 'like', background: false });
  callback({ action: 'seekForward', background: false });
  callback({ action: 'seekBack', background: false });
  audio.currentTime = 3;
  callback({ action: 'seekBack', background: false });
  assert.equal(likes, 1);
  assert.deepEqual(seeks, [100, 85, 0]);
});

test('helpers normalize physical keys and reject duplicate bindings without persistence', () => {
  const ui = mount();
  const { helpers } = ui;
  assert.equal(helpers.hotkeyFromEvent({ key: 'к', code: 'KeyR', ctrlKey: true }), 'Ctrl+R');
  assert.equal(helpers.hotkeyFromEvent({ key: 'Control', ctrlKey: true }), '');
  assert.equal(helpers.hotkeyFromEvent({ key: 'a', isComposing: true }), '');
  assert.equal(helpers.validateHotkeys(helpers.DEFAULT_HOTKEYS), '');
  assert.throws(() => helpers.saveHotkeys({ ...helpers.DEFAULT_HOTKEYS, next: 'ctrl+up' }), /несколько раз/);
  assert.equal(ui.writes, 0);
});

test('capture preserves Tab, cancels Escape and ignores modifier-only and repeated keys', () => {
  const ui = mount();
  assert.equal(ui.input('next').props.readOnly, true);
  for (const shiftKey of [false, true]) {
    const tab = ui.key('next', { key: 'Tab', shiftKey });
    assert.equal(tab.prevented, false);
    assert.equal(tab.stopped, false);
    assert.equal(tab.blurred, false);
  }
  const escape = ui.key('next', { key: 'Escape' });
  assert.equal(escape.prevented, true);
  assert.equal(escape.blurred, true);
  ui.key('next', { key: 'Control', ctrlKey: true });
  ui.key('next', { key: 'x', code: 'KeyX', repeat: true });
  ui.key('next', { key: 'Unidentified' });
  assert.equal(ui.input('next').props.value, 'Ctrl+Right');
  assert.equal(ui.writes, 0);
  assert.equal(ui.events.length, 0);
});

test('capture prevents browser shortcuts, keeps a draft, then saves and notifies the parent', () => {
  const ui = mount();
  const event = ui.key('next', { key: 'к', code: 'KeyR', ctrlKey: true, shiftKey: true });
  assert.equal(event.prevented, true);
  assert.equal(event.stopped, true);
  assert.equal(event.blurred, true);
  assert.equal(ui.input('next').props.value, 'Ctrl+Shift+R');
  assert.equal(ui.writes, 0);
  assert.equal(ui.events.length, 0);
  ui.click('Сохранить');
  assert.equal(ui.writes, 1);
  assert.equal(ui.helpers.readHotkeys().next, 'Ctrl+Shift+R');
  assert.equal(ui.events.length, 1);
  assert.equal(ui.events[0].type, 'wavely:hotkeys-change');
  assert.equal(ui.events[0].detail.next, 'Ctrl+Shift+R');
});

test('duplicates are shown and cannot be saved; reset persists defaults and notifies', () => {
  const ui = mount();
  ui.key('next', { key: 'ArrowUp', ctrlKey: true });
  assert.ok(ui.render().some((node) => node.props.role === 'alert' && /несколько раз/.test(node.props.children)));
  ui.click('Сохранить');
  assert.equal(ui.writes, 0);
  assert.equal(ui.events.length, 0);
  ui.click('Сбросить к стандартным');
  assert.equal(ui.writes, 1);
  assert.equal(ui.input('next').props.value, 'Ctrl+Right');
  assert.equal(ui.events.length, 1);
  assert.equal(ui.events[0].type, 'wavely:hotkeys-change');
  assert.equal(ui.helpers.validateHotkeys(ui.events[0].detail), '');
});

test('failed save or reset reports an error without notifying or replacing the draft', () => {
  const ui = mount();
  ui.key('next', { key: 'x', code: 'KeyX', ctrlKey: true });
  ui.failStorage();
  for (const label of ['Сохранить', 'Сбросить к стандартным']) {
    ui.click(label);
    assert.equal(ui.input('next').props.value, 'Ctrl+X');
    assert.ok(ui.render().some((node) => node.props.role === 'alert' && node.props.children === 'Storage unavailable'));
  }
  assert.equal(ui.writes, 0);
  assert.equal(ui.events.length, 0);
});

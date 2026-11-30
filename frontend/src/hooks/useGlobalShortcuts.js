import { useEffect, useRef } from 'react';
import { matchHotkey, readOsdPosition } from '../lib/hotkeys';

// Шаг перемотки клавишами: 10 секунд — привычка из плееров, 5 слишком мелко.
const SEEK_STEP = 10;

function themeColors() {
  const style = getComputedStyle(document.documentElement);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  return Object.fromEntries(Object.entries({ background: 'panel', text: 'text', muted: 'muted', accent: 'accent', border: 'border' }).map(([key, token]) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = style.getPropertyValue(`--appearance-${token}`).trim() || '#141724';
    context.fillRect(0, 0, 1, 1);
    const rgb = context.getImageData(0, 0, 1, 1).data;
    return [key, `#${[...rgb].slice(0, 3).map((value) => value.toString(16).padStart(2, '0')).join('')}`];
  }));
}

export default function useGlobalShortcuts(options) {
  const latest = useRef(options);
  latest.current = options;
  const pendingOsd = useRef(null);
  const timer = useRef(null);
  const failed = useRef(new Set(Object.keys(options.hotkeys)));
  const registration = useRef(0);
  const sendOsd = () => {
    const pending = pendingOsd.current;
    if (!pending || Date.now() - pending.at > 1800) return;
    const { track, audio, repeat } = latest.current;
    window.api?.showShortcutOsd?.({
      action: pending.action, position: readOsdPosition(),
      title: track.title, artist: track.artist, cover: track.cover,
      isPlaying: audio.isPlaying, volume: Math.round((audio.muted ? 0 : audio.volume) * 100),
      repeat, colors: themeColors(),
    });
  };
  useEffect(() => {
    if (window.api?.runtime !== 'tauri') return;
    window.api.prepareShortcutOsd?.(options.track?.cover);
  }, [options.track?.cover]);
  const execute = (action, background) => {
    const { audio, next, prev, togglePlayback, toggleRepeat, toggleLike } = latest.current;
    if (action === 'volumeUp') audio.setVolume(Math.min(1, audio.volume + 0.05));
    if (action === 'volumeDown') audio.setVolume(Math.max(0, audio.volume - 0.05));
    if (action === 'next') next();
    if (action === 'previous') prev();
    if (action === 'repeat') toggleRepeat();
    if (action === 'stop') togglePlayback();
    if (action === 'like') toggleLike?.();
    // Перемотка не выходит за границы трека: на конце duration seek() просто упрётся в предел.
    if (action === 'seekForward') audio.seek(Math.min(audio.duration || Infinity, audio.currentTime + SEEK_STEP));
    if (action === 'seekBack') audio.seek(Math.max(0, audio.currentTime - SEEK_STEP));
    if (background) {
      pendingOsd.current = { action, at: Date.now() };
      clearTimeout(timer.current);
      timer.current = setTimeout(sendOsd, window.api?.runtime === 'tauri' ? 0 : 60);
    }
  };

  useEffect(() => {
    let active = true;
    const revision = ++registration.current;
    failed.current = new Set(Object.keys(options.hotkeys));
    window.api?.configureShortcuts?.(options.hotkeys).then((result) => {
      if (!active || registration.current !== revision) return;
      failed.current = new Set(result.failed || []);
      window.dispatchEvent(new CustomEvent('wavely:shortcut-status', { detail: result }));
    }).catch(() => {
      if (active) window.dispatchEvent(new CustomEvent('wavely:shortcut-status', { detail: { ok: false, failed: Object.keys(options.hotkeys) } }));
    });
    return () => { active = false; };
  }, [options.hotkeys]);

  useEffect(() => {
    const unsubscribe = window.api?.onShortcut?.(({ action, background }) => {
      if (!latest.current.hotkeys[action]) return;
      const target = document.activeElement;
      if (!background && target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      execute(action, background);
    });
    const onKeyDown = (event) => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      const action = Object.entries(latest.current.hotkeys).find(([, binding]) => matchHotkey(event, binding))?.[0];
      if (!action) return;
      event.preventDefault();
      if (failed.current.has(action)) execute(action, false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsubscribe?.();
      window.removeEventListener('keydown', onKeyDown);
      clearTimeout(timer.current);
    };
  }, []);

  useEffect(() => {
    sendOsd();
  }, [options.track, options.audio.isPlaying, options.audio.volume, options.audio.muted, options.repeat, options.appearance]);
}

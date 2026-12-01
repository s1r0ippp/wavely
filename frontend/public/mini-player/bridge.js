// Keep the original renderer independent of Electron/Tauri transport.
(() => {
  const { invoke } = window.__TAURI__.core;
  const callbacks = new Map();
  const subscriptions = [];
  const report = (error) => console.error('[mini-player]', error);
  const subscribe = (name, callback) => {
    if (typeof callback !== 'function') return () => {};
    const listeners = callbacks.get(name) || new Set();
    callbacks.set(name, listeners);
    listeners.add(callback);
    return () => listeners.delete(callback);
  };
  window.miniPlayer = {
    onState: (callback) => subscribe('state', callback),
    onActive: (callback) => subscribe('active', callback),
    onLevels: (callback) => subscribe('levels', callback),
    command(action, value = null) {
      if (!['toggle', 'next', 'previous', 'seek', 'volume', 'like', 'dislike', 'lock', 'compact', 'ignore', 'volume-popup', 'drag-start', 'drag-move', 'drag-end', 'close', 'open-main'].includes(action)) return;
      return invoke('mini_command', { action, value }).catch(report);
    },
  };
  // Defer ready until renderer.js has subscribed and all native listeners exist.
  const listening = Promise.all(['state', 'active', 'levels'].map(async (name) => {
    const unlisten = await window.__TAURI__.event.listen(`mini-player:${name}`, ({ payload }) => {
      for (const callback of callbacks.get(name) || []) callback(name === 'active' ? payload === true : payload);
    });
    subscriptions.push(unlisten);
  }));
  const ready = () => listening.then(() => invoke('mini_ready')).catch(report);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
  window.addEventListener('pagehide', () => { for (const unlisten of subscriptions) unlisten(); callbacks.clear(); }, { once: true });
})();

(() => {
  const listeners = [];
  window.osd = {
    onPayload(callback) { listeners.push({ name: 'osd:payload', callback }); },
    onHide(callback) { listeners.push({ name: 'osd:hide', callback }); },
    artwork(url) { return window.__TAURI__.core.invoke('artwork_pixels', { url }); },
  };
  window.addEventListener('DOMContentLoaded', async () => {
    try {
      await Promise.all(listeners.map(({ name, callback }) => window.__TAURI__.event.listen(name, (event) => callback(event.payload))));
      await window.__TAURI__.core.invoke('osd_ready');
    } catch (error) { console.error('[osd-ready]', error); }
  }, { once: true });
})();

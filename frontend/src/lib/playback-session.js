import { slimTrack } from './library';

const KEY = 'wavely.playback-session.v1';
export function readPlaybackSession() {
  if (typeof window !== 'undefined' && window.api?.loadPlaybackSession) {
    return window.api.loadPlaybackSession().then((response) => {
      if (!response.ok) throw new Error(response.error || 'Не удалось восстановить очередь');
      return response.data;
    });
  }
  try {
    const data = JSON.parse(localStorage.getItem(KEY));
    if (data?.version !== 1 || !Array.isArray(data.queue) || !Number.isInteger(data.index) || data.index < 0 || data.index >= data.queue.length) return null;
    const queue = data.queue.slice(0, 500);
    if (queue.length <= data.index || !queue.every((t) => t && typeof t.title === 'string' && typeof t.id === 'string' && ['youtube', 'spotify', 'deezer', 'public-vk', 'vk', 'unknown', 'local'].includes(t.source))) return null;
    return { queue: queue.map(slimTrack), index: data.index, position: Number.isFinite(data.position) ? Math.max(0, data.position) : 0, wave: data.wave === true };
  } catch { return null; }
}
export function savePlaybackSession(queue, index, position, { wave = false } = {}) {
  if (!queue.length || index < 0 || index >= queue.length || queue.length > 500) return;
  try {
    const data = { version: 1, queue: queue.map(slimTrack), index, position: Math.max(0, Number(position) || 0), wave: wave === true };
    if (typeof window !== 'undefined' && window.api?.savePlaybackSession) return window.api.savePlaybackSession(data);
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch (error) { console.error('[session-save]', error.name); }
}

// Resolution includes provider matching and a backend resolveAudio deadline of 60s.
export const RESOLVE_TIMEOUT_MS = 75000;
export const LOAD_TIMEOUT_MS = 30000;

export function isCurrentAudioRequest(request, activeRequest, requestId, element, trackId) {
  if (!request || request !== activeRequest || request.id !== requestId || request.trackId !== trackId) return false;
  if (!request.element) return element == null && request.url == null;
  return request.element === element && request.url === element?.src;
}

export function isAudioAlreadyPlaying(element) {
  return Boolean(element && element.currentTime > 2 && !element.paused);
}

// IPC success only means the disk download was queued, not that it finished.
// Suppress repeats briefly, but let failed/expired preparations be tried again.
export function prefetchTrack(entries, key, track, send, now = Date.now()) {
  if (!track || !key || ['local', 'soundcloud'].includes(track.source)) return;
  const previous = entries.get(key);
  if (previous && (previous.pending || now - previous.time < (previous.failed ? 30000 : 5 * 60 * 1000))) return;
  if (!previous && entries.size >= 64) {
    const oldest = [...entries].find(([, entry]) => !entry.pending);
    if (!oldest) return;
    entries.delete(oldest[0]);
  }
  const entry = { pending: true, time: now };
  entries.delete(key);
  entries.set(key, entry);
  const finish = (result) => {
    if (entries.get(key) !== entry) return;
    entry.pending = false;
    entry.failed = !result?.ok;
  };
  try {
    return Promise.resolve(send(track)).then(finish, () => finish(null));
  } catch {
    finish(null);
  }
}

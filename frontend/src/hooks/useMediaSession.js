import { useEffect } from 'react';

// Медиа-кнопки Windows (клавиатура, наушники, плашка громкости): Chromium связывает Media Session с системой.
function artworkOf(cover) {
  if (typeof cover !== 'string' || !/^(https?:|data:image\/)/i.test(cover)) return [];
  return [{ src: cover, sizes: '512x512' }];
}

export default function useMediaSession({ track, hasTrack, isPlaying, duration, currentTime, onPlay, onPause, onNext, onPrevious, onSeek }) {
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    if (!hasTrack) { navigator.mediaSession.metadata = null; return; }
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: track.title || '', artist: track.artist || '', album: 'Wavely', artwork: artworkOf(track.cover),
      });
    } catch { /* нестандартная обложка: играем без неё */ }
  }, [hasTrack, track.title, track.artist, track.cover]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = !hasTrack ? 'none' : isPlaying ? 'playing' : 'paused';
  }, [hasTrack, isPlaying]);

  useEffect(() => {
    if (!('mediaSession' in navigator) || !hasTrack || !(duration > 0)) return;
    try {
      navigator.mediaSession.setPositionState({ duration, position: Math.min(duration, Math.max(0, currentTime)), playbackRate: 1 });
    } catch { /* позиция вне диапазона: пропускаем */ }
  }, [hasTrack, duration, Math.floor(currentTime / 5)]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return undefined;
    const handlers = {
      play: onPlay, pause: onPause, nexttrack: onNext, previoustrack: onPrevious,
      seekto: (details) => { if (Number.isFinite(details?.seekTime)) onSeek(details.seekTime); },
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* действие не поддерживается */ }
    }
    return () => {
      for (const action of Object.keys(handlers)) {
        try { navigator.mediaSession.setActionHandler(action, null); } catch { /* уже снят */ }
      }
    };
  }, [onPlay, onPause, onNext, onPrevious, onSeek]);
}

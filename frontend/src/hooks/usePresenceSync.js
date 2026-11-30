import { useEffect, useRef } from 'react';

// Сообщает главному процессу, что играет: Discord Rich Presence и скробблинг в Last.fm.
export default function usePresenceSync({ track, hasTrack, isPlaying, duration, getPosition, instance, isLoading, audioRef }) {
  const positionRef = useRef(getPosition);
  positionRef.current = getPosition;
  useEffect(() => {
    const api = window.api?.presence;
    if (!api?.update) return;
    if (!hasTrack) { api.update({ id: '', isPlaying: false }); return; }
    api.update({
      id: String(track.id ?? ''), title: track.title || '', artist: track.artist || '',
      cover: typeof track.cover === 'string' ? track.cover : '',
      duration: Number.isFinite(duration) ? duration : 0,
      position: positionRef.current() || 0,
      isPlaying,
    });
  }, [hasTrack, track.id, track.title, track.artist, track.cover, isPlaying, duration]);

  // Native listening accounting needs observations, not an assumed running clock.
  useEffect(() => {
    if (!window.api?.listeningUpdate || !hasTrack) return;
    const element = audioRef?.current;
    const send = (stopped = false) => window.api.listeningUpdate({
      source: track.source || 'unknown', id: String(track.id), instance: String(instance),
      title: track.title || '', artist: track.artist || '',
      position: positionRef.current() || 0, duration: Number.isFinite(duration) ? duration : 0,
      playing: !stopped && isPlaying && !element?.paused,
      buffering: Boolean(isLoading || (element && element.readyState < 3)),
      seeking: element?.seeking === true,
    });
    send();
    const timer = setInterval(send, 5000);
    const changed = () => send();
    for (const event of ['seeking', 'seeked', 'waiting', 'playing', 'pause', 'ended']) element?.addEventListener(event, changed);
    return () => {
      clearInterval(timer);
      for (const event of ['seeking', 'seeked', 'waiting', 'playing', 'pause', 'ended']) element?.removeEventListener(event, changed);
      send(true);
    };
  }, [hasTrack, track.id, track.source, track.title, track.artist, instance, isPlaying, isLoading, duration, audioRef]);
}

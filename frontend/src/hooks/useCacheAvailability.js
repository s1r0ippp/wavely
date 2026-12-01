import { useEffect, useMemo, useState } from 'react';
import { trackKey } from '../lib/library';

export default function useCacheAvailability(items) {
  const [available, setAvailable] = useState({});
  // Playback updates must not re-query the filesystem on each render.
  const signature = JSON.stringify(items.slice(0, 500).map(({ track }) => [trackKey(track), track.ytId, track.title, track.artist]));
  const tracks = useMemo(() => items.slice(0, 500).map(({ track }) => track), [signature]);
  useEffect(() => {
    if (!window.api?.cacheAvailability || !tracks.length) { setAvailable({}); return; }
    let disposed = false;
    let timer;
    const refresh = async () => {
      try {
        const result = await window.api.cacheAvailability(tracks);
        if (!disposed) setAvailable(result?.ok ? Object.fromEntries((result.items || []).map((item) => [item.key, item.status])) : {});
      } catch { if (!disposed) setAvailable({}); }
      if (!disposed) timer = setTimeout(refresh, document.hidden ? 30000 : 10000);
    };
    refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, [tracks]);
  return available;
}

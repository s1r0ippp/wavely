import { useEffect, useMemo, useRef, useState } from 'react';
import { createWaveFeed } from '../lib/wave-feed';
import { blockedRecommendation, isArtistBanned } from '../lib/library';

export default function useWaveFeed(preferences) {
  const latest = useRef(preferences);
  latest.current = preferences;
  const [state, setState] = useState({ tracks: [], status: 'idle', error: '' });
  const controller = useRef(null);
  if (!controller.current) {
    controller.current = createWaveFeed({
      recommend: (payload) => window.api.recommend(payload),
      search: (payload) => window.api.searchMusic(payload),
      getPreferences: () => latest.current,
      onChange: setState,
    });
  }
  useEffect(() => () => controller.current.dispose(), []);
  const tracks = useMemo(() => state.tracks.filter((track) => !blockedRecommendation(track, preferences.dislikes) && !isArtistBanned(track, preferences.bannedArtists)), [state.tracks, preferences.dislikes, preferences.bannedArtists]);
  return { ...state, tracks, load: controller.current.load, adopt: controller.current.adopt };
}

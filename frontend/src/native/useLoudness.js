import { useEffect } from 'react';
import { beginLoudnessStatus } from '../lib/loudness-status';
export { readLoudnessStatus, subscribeLoudnessStatus } from '../lib/loudness-status';

// Per-source gain starts at unity in Rust; never alter an outgoing crossfade source.
export function prepareTrackLoudness() {}
export default function useLoudness(audioRef, key, enabled, generation = 0) {
  useEffect(() => {
    const audio = audioRef.current;
    const api = window.api?.nativeAudio;
    if (!audio || !api?.normalization) return;
    let disposed = false;
    let revision = 0;
    let status;
    const measure = async () => {
      const request = ++revision;
      const token = audio.token;
      const url = audio.src;
      status?.clear();
      const streaming = url?.startsWith('wavely-stream:');
      status = beginLoudnessStatus(enabled && key && url && !streaming ? { key, phase: 'measuring' } : null);
      const current = () => !disposed && revision === request && audio.token === token && audio.src === url;
      if (!url || !audio.readyState) return;
      try {
        await api.normalization({ token, gain: 1 });
        if (!enabled || streaming || !current()) return;
        const result = await api.loudness(url);
        if (!current() || result.skipped) return;
        await api.normalization({ token, gain: result.gain });
        if (!current()) return;
        status.update({ phase: 'applied', seconds: result.analyzedSeconds, lufs: result.lufs,
          appliedDb: 20 * Math.log10(result.gain), desiredDb: 20 * Math.log10(result.gain) });
      } catch (error) {
        if (current()) status?.update({ phase: 'error', error: String(error?.message || error) });
      }
    };
    audio.addEventListener('loadedmetadata', measure);
    measure();
    return () => { disposed = true; revision += 1; status?.clear(); audio.removeEventListener('loadedmetadata', measure); };
  }, [audioRef, key, enabled, generation]);
}

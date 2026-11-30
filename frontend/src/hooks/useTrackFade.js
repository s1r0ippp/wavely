import { useEffect } from 'react';
import { getFadeNode } from './useAudioAnalyser';

// Плавные переходы: конец трека затихает, начало следующего нарастает.
// Огибающая считается от позиции воспроизведения, поэтому перемотка и пропуск трека работают сами собой.
export default function useTrackFade(audioRef, seconds, generation = 0) {
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return undefined;

    const envelope = () => {
      const { currentTime, duration } = audio;
      // Короткие треки и потоки без известной длины не трогаем.
      if (!(seconds > 0) || !Number.isFinite(duration) || duration < seconds * 4) return 1;
      const fadeIn = Math.min(1, currentTime / seconds);
      const fadeOut = Math.min(1, Math.max(0, (duration - currentTime) / seconds));
      return Math.max(0, Math.min(fadeIn, fadeOut)) ** 1.5; // чуть круче линейной: на слух выходит ровнее
    };

    const apply = (immediate = false) => {
      const node = getFadeNode(audio);
      if (!node) return;
      const target = seconds > 0 ? envelope() : 1;
      const now = node.context.currentTime;
      node.gain.cancelScheduledValues(now);
      if (immediate) node.gain.setValueAtTime(target, now);
      else node.gain.setTargetAtTime(target, now, 0.12);
    };

    // Новый трек начинается с тишины, чтобы первые доли секунды не звучали на полной громкости.
    const onLoadStart = () => apply(true);
    const onTime = () => apply(false);
    audio.addEventListener('loadstart', onLoadStart);
    audio.addEventListener('seeked', onTime);
    audio.addEventListener('timeupdate', onTime);
    apply(true);
    return () => {
      audio.removeEventListener('loadstart', onLoadStart);
      audio.removeEventListener('seeked', onTime);
      audio.removeEventListener('timeupdate', onTime);
      const node = getFadeNode(audio);
      if (node) { node.gain.cancelScheduledValues(node.context.currentTime); node.gain.setValueAtTime(1, node.context.currentTime); }
    };
  }, [audioRef, seconds, generation]);
}

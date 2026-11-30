import { isPageBlurred, isPageHidden } from '../lib/page-activity';
import { useEffect, useRef } from 'react';
import { subscribeAppearance } from '../lib/appearance';

const LAYERS = 8;
const GAP = 3;
const MAX_POINTS = 1600;
const DOT_SIZE = 1.2;
const GLOW_SIZE = 4;
const TAU = Math.PI * 2;

export default function WaveVisualizer({ analyser, isPlaying }) {
  const canvasRef = useRef(null);
  const playbackRef = useRef({ analyser, isPlaying });

  useEffect(() => {
    playbackRef.current = { analyser, isPlaying };
  }, [analyser, isPlaying]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!context) return undefined;

    let width = 0;
    let height = 0;
    let frame = 0;
    let lastDraw = null;
    let phase = 0;
    let speed = 0.22;
    let disposed = false;
    let visible = true;
    let source = null;
    let samples = null;
    let bands = [];
    let neonColor = '183, 163, 255';

    const levels = [0, 0, 0];
    const targets = [0, 0, 0];
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const rgb = (color, fallback) => {
      // Canvas normalizes CSS colors; sampling once per theme change also
      // handles rgb(), color-mix() and future palette formats consistently.
      const probe = document.createElement('canvas').getContext('2d');
      if (!probe) return fallback;
      probe.canvas.width = probe.canvas.height = 1;
      probe.fillStyle = color;
      probe.fillRect(0, 0, 1, 1);
      return Array.from(probe.getImageData(0, 0, 1, 1).data).slice(0, 3).join(', ');
    };

    const readAudio = (elapsed) => {
      const playback = playbackRef.current;
      targets.fill(0);
      if (playback.analyser && playback.isPlaying) {
        try {
          const node = playback.analyser;
          if (source !== node || samples?.length !== node.frequencyBinCount) {
            source = node;
            samples = new Uint8Array(node.frequencyBinCount);
            const binHz = node.context.sampleRate / node.fftSize;
            bands = [[30, 250], [250, 4000], [4000, 16000]].map(([low, high]) => [
              Math.max(1, Math.ceil(low / binHz)),
              Math.min(samples.length, Math.ceil(high / binHz)),
            ]);
          }
          node.getByteFrequencyData(samples);
          bands.forEach(([start, end], index) => {
            let energy = 0;
            for (let bin = start; bin < end; bin += 1) {
              const value = samples[bin] / 255;
              energy += value * value;
            }
            targets[index] = Math.sqrt(energy / Math.max(1, end - start));
          });
        } catch {
          // A detached analyser falls back to the same gentle idle motion.
          targets.fill(0);
          source = null;
        }
      }
      levels.forEach((level, index) => {
        const response = targets[index] > level ? 0.045 : 0.42;
        levels[index] += (targets[index] - level) * (1 - Math.exp(-elapsed / response));
      });
    };

    const draw = (elapsed = 0) => {
      if (disposed || isPageHidden() || !visible || !width || !height) return;
      readAudio(elapsed);
      const [bass, mid, treble] = levels;
      const centerY = height / 2;
      const targetSpeed = playbackRef.current.isPlaying ? 0.95 + bass * 1.1 + mid * 0.55 : 0.7;
      speed += (targetSpeed - speed) * (1 - Math.exp(-elapsed / 0.35));
      // Keep a gentle continuous drift even when the system requests reduced motion.
      phase += elapsed * speed * (motion.matches ? 0.18 : 1);
      // Match a 0.2 fade at 60 Hz while keeping trail duration frame-rate independent.
      context.shadowBlur = 0;
      const fade = elapsed > 0 ? 1 - Math.pow(0.8, elapsed * 60) : 1;
      // Erase only existing pixels: trails fade to transparency, never to a
      // cumulative opaque theme-colored rectangle over the user's background.
      context.globalCompositeOperation = 'destination-out';
      context.fillStyle = `rgba(0, 0, 0, ${fade})`;
      context.fillRect(0, 0, width, height);
      context.globalCompositeOperation = 'source-over';
      const points = Math.min(MAX_POINTS, Math.max(2, Math.ceil(width / GAP)));

      // Draw far-to-near; one batched path per layer keeps thousands of dots cheap.
      // Draw far-to-near; one batched path per layer keeps thousands of dots cheap.
      for (let layer = 0; layer < LAYERS; layer += 1) {
        const depth = (layer + 1) / LAYERS;
        const sign = layer % 2 === 0 ? 1 : -1;

        // --- ИЗМЕНЕНИЕ СКОРОСТИ И ФАЗЫ СЛОЕВ ---
        // Используем тригонометрию Math.sin(layer) для создания хаотичной,
        // но стабильной разницы в скоростях. Слои будут перекатываться асинхронно.
        const speedMultiplier = Math.sin(layer * 1.7) * 0.6 + 1.1;
        const layerPhase = phase * sign * speedMultiplier;

        const amplitude = height * 0.22 * (0.6 + depth * 0.5) * (1 + bass * 1.5);
        const radius = DOT_SIZE * (0.7 + depth * 0.6);
        const detailAmplitude = treble * height * 0.06;
        const depthOffset = (depth - 0.5) * height * 0.08;

        const availableHeight = Math.max(0, height / 2 - radius - GLOW_SIZE * 3);
        const peakDisplacement = amplitude + detailAmplitude + Math.abs(depthOffset);
        const amplitudeScale = Math.min(1, availableHeight / Math.max(1, peakDisplacement));

        // --- КОРРЕКЦИЯ ПРОЗРАЧНОСТИ ДЛЯ ИСКЛЮЧЕНИЯ КАШИ ---
        // Делаем дальние слои (низкий depth) более приглушенными и дымчатыми
        const opacity = 0.06 + depth * 0.45;

        context.fillStyle = `rgba(${neonColor}, ${opacity})`;
        context.shadowColor = `rgba(${neonColor}, ${opacity * 0.65})`;
        context.shadowBlur = GLOW_SIZE;
        context.beginPath();
        for (let point = 0; point <= points; point += 1) {
          const fraction = point / points;
          const x = fraction * width;
          const edgeFade = Math.sin(fraction * Math.PI);

          // --- ИЗМЕНЕНИЕ ЧАСТОТЫ (РАЗНОС ВОЛН) ---
          // Меняем шаг изменения частоты (0.35 вместо 0.2), чтобы волны имели
          // разную длину и не накладывались кучно друг на друга по горизонтали
          const angle = fraction * TAU * (1 + layer * 0.35 + mid * 0.3);

          const y = centerY + edgeFade * amplitudeScale * (
            Math.sin(angle + layerPhase + x / 120) * Math.cos(angle * 0.5) * amplitude
            + Math.sin(angle * 2.3 - layerPhase) * detailAmplitude
            + depthOffset
          );
          const dotRadius = radius * (0.2 + edgeFade * 0.8);
          context.moveTo(x + dotRadius, y);
          context.arc(x, y, dotRadius, 0, TAU);
        }
        context.fill();
      }
      context.shadowBlur = 0;
    };

    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      width = Math.max(0, bounds.width);
      height = Math.max(0, bounds.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw();
    };
    const readColors = ({ theme }) => {
      const style = getComputedStyle(canvas);
      const accent = theme === 'amoled' ? '#c8c8c8'
        : theme.startsWith('gruvbox') ? '#b8bb26'
          : style.getPropertyValue('--appearance-accent').trim() || '#b7a3ff';
      neonColor = rgb(accent, '183, 163, 255');
      context.clearRect(0, 0, width, height);
      draw();
    };
    const tick = (now) => {
      frame = 0;
      if (disposed || isPageHidden() || !visible) return;
      const interval = 1000 / (isPageBlurred() ? 30 : 60);
      if (lastDraw === null || now - lastDraw >= interval - 1) {
        const elapsed = lastDraw === null ? interval / 1000 : Math.min((now - lastDraw) / 1000, 0.1);
        // A small scheduling tolerance avoids accidental 30 FPS on 60 Hz displays.
        lastDraw = now;
        draw(elapsed);
      }
      frame = window.requestAnimationFrame(tick);
    };
    const updateMotion = () => {
      window.cancelAnimationFrame(frame);
      frame = 0;
      lastDraw = null;
      if (disposed || isPageHidden() || !visible) return;
      draw();
      frame = window.requestAnimationFrame(tick);
    };

    const unsubscribe = subscribeAppearance(readColors);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);
    const visibilityObserver = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
        const entry = entries.find((item) => item.target === canvas);
        if (disposed || !entry || visible === entry.isIntersecting) return;
        visible = entry.isIntersecting;
        updateMotion();
      }) : null;
    visibilityObserver?.observe(canvas);
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', updateMotion);
    motion.addEventListener('change', updateMotion);
    resize();
    updateMotion();

    return () => {
      disposed = true;
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      visibilityObserver?.disconnect();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', updateMotion);
      motion.removeEventListener('change', updateMotion);
      unsubscribe();
      samples = null;
      source = null;

      canvas.width = 0;
      canvas.height = 0;
    };
  }, []);

  return (
    <div className="pointer-events-none relative h-full w-full overflow-visible" aria-hidden="true">
      <canvas ref={canvasRef} className="block h-full w-full" aria-hidden="true" />
    </div>
  );
}

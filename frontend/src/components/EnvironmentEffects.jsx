import { isPageBlurred, isPageHidden } from '../lib/page-activity';
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { subscribeAppearance } from '../lib/appearance';
import { RAIN_LAYERS, createWeatherSprites, createSnowcap, depositSnow, snowHeight, panelTopInsets, easeSnow, runoffMotion } from '../lib/environment-rendering';

import { createAmbientRenderer } from '../lib/ambient-rendering';

const PRESETS = new Set(['snow', 'rain', 'bubbles', 'gold-dust', 'light-rain', 'fireflies', 'sakura', 'leaves', 'sparks']);
const TAU = Math.PI * 2;
const MAX_PARTICLES = 180;
const MAX_RIPPLES = 20;

const PANEL_INTERVAL = 250;
const random = (min, max) => min + Math.random() * (max - min);

export default function EnvironmentEffects({ preset = 'off', intensity = 1, isPlaying = false, surfacesEnabled = true }) {
  const canvasRef = useRef(null);
  const decorationRef = useRef(null);
  const playbackRef = useRef({ isPlaying });
  const intensityRef = useRef(1);
  intensityRef.current = Number.isFinite(intensity) ? Math.max(0.25, Math.min(2, intensity)) : 1;

  useEffect(() => {
    playbackRef.current = { isPlaying };
  }, [isPlaying]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    const decoration = decorationRef.current;
    const decor = decoration?.getContext('2d');
    if (!context || !decor) return undefined;
    if (!PRESETS.has(preset)) {
      context.clearRect(0, 0, canvas.width, canvas.height);
      decor.clearRect(0, 0, decoration.width, decoration.height);
      return undefined;
    }

    let width = 0;
    let height = 0;
    let dpr = 1;
    let frame = 0;
    let lastDraw = null;
    let lastMeasure = -Infinity;
    let disposed = false;
    let phase = 0;
    const independentMotion = preset === 'bubbles' || preset === 'gold-dust' || preset === 'light-rain';
    const ambient = preset !== 'rain' && preset !== 'snow' ? createAmbientRenderer(preset) : null;
    let panels = [];
    let protectedRects = [];
    let rainOpacity = 0.5;
    const weather = createWeatherSprites();
    const particles = [];
    const ripples = [];

    const runoff = [];

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

    const readColors = ({ theme }) => {
      rainOpacity = theme === 'default' || theme === 'amoled' || theme === 'tokyo-night' ? 0.5 : 0.45;

    };

    const resetParticle = (particle, initial = false) => {
      particle.x = random(0, width);
      particle.y = initial ? random(0, height) : -12;
      particle.size = random(0.8, 2.4);
      particle.speed = random(0.65, 1.35);
      particle.angle = random(0, TAU);
      particle.seed = random(0, TAU);
      particle.layer = Math.floor(random(0, 3));
      particle.size = preset === 'snow' ? random(1, 2) * (1 + particle.layer * 0.85) : particle.size;
      particle.sway = random(9, 24);
      particle.swayRate = random(0.55, 1.1);

      return particle;
    };

    const measure = (now) => {
      if (now - lastMeasure < PANEL_INTERVAL) return;
      lastMeasure = now;
      const bounds = canvas.getBoundingClientRect();
      const nextWidth = Math.max(0, bounds.width);
      const nextHeight = Math.max(0, bounds.height);
      const nextDpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 1.5));
      if (width !== nextWidth || height !== nextHeight || dpr !== nextDpr) {
        width = nextWidth;
        height = nextHeight;
        dpr = nextDpr;
        for (const [surface, brush] of [[canvas, context], [decoration, decor]]) {
          surface.width = Math.max(1, Math.round(width * dpr));
          surface.height = Math.max(1, Math.round(height * dpr));
          brush.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
      }
      if (!surfacesEnabled) {
        panels = [];
        protectedRects = [];
        ambient?.setPanels(panels);
        ripples.length = 0;
        runoff.length = 0;
        return;
      }
      const scaleX = bounds.width ? width / bounds.width : 1;
      const scaleY = bounds.height ? height / bounds.height : 1;
      const previous = new Map(panels.map((panel) => [panel.element, panel]));
      panels = Array.from(document.querySelectorAll('footer.liquid-glass-panel, .my-wave-card'), (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width < 80 || rect.height <= 0
          || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0'
          || rect.bottom <= bounds.top || rect.top < bounds.top || rect.top >= bounds.bottom
          || rect.right <= bounds.left || rect.left >= bounds.right
          || element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return null;
        const [insetLeft, insetRight] = panelTopInsets(rect.width, rect.height,
          style.borderTopLeftRadius, style.borderTopRightRadius);
        return {
          element,
          left: (rect.left - bounds.left) * scaleX,
          right: (rect.right - bounds.left) * scaleX,
          top: (rect.top - bounds.top) * scaleY,
          snowLeft: (rect.left + insetLeft - bounds.left) * scaleX,
          snowRight: (rect.right - insetRight - bounds.left) * scaleX,
          insetLeft: insetLeft * scaleX,
          insetRight: insetRight * scaleX,
          wave: element.classList.contains('my-wave-card'),
          water: previous.get(element)?.water || [0, 0],
          snowTarget: previous.get(element)?.snowTarget || new Float32Array(65),
          snow: previous.get(element)?.snow || new Float32Array(65),
          snowcap: previous.get(element)?.snowcap || null,
          snowDirty: previous.get(element)?.snowDirty ?? false,

          snowWidth: previous.get(element)?.snowWidth || 0,
          snowDpr: previous.get(element)?.snowDpr || 0,

        };
      }).filter(Boolean).sort((a, b) => a.top - b.top);
      // Clear decorations beneath nearby text and controls, including content
      // immediately above the panel, not just content inside it.
      protectedRects = Array.from(document.querySelectorAll(
        'button, a, input, textarea, select, svg, h1, h2, h3, h4, p, span, label, [role="button"]',
      )).filter((element) => !panels.some((panel) => panel.element === element))
        .map((element) => element.getBoundingClientRect()).filter((rect) => (
        rect.width > 0 && rect.height > 0 && panels.some((panel) => (
          rect.bottom >= panel.top - 12 && rect.top <= panel.top + 10
          && rect.right >= panel.left && rect.left <= panel.right
        ))
      ));
      ambient?.setPanels(panels);
      for (const records of [ripples]) {
        for (let i = records.length - 1; i >= 0; i -= 1) {
          const panel = panels.find((item) => item.element === records[i].panel);
          if (!panel || records[i].x > panel.right - panel.left) records.splice(i, 1);
        }
      }
    };
    const onGeometryChange = () => {
      lastMeasure = -Infinity;
      if (!isPageHidden()) {
        measure(performance.now());
        decor.clearRect(0, 0, width, height);
      }
    };


    const clipEdge = (panel) => {
      decor.beginPath();
      decor.rect(panel.left, panel.top - 3, panel.right - panel.left, 3);
      decor.clip();
    };

    const drawSnow = (elapsed) => {
      for (const panel of panels) {
        const stripWidth = panel.snowRight - panel.snowLeft;
        if (stripWidth <= 0) continue;
        panel.snowDirty = easeSnow(panel.snow, panel.snowTarget, elapsed) || panel.snowDirty;
        if (panel.snowDirty
          || (panel.snowcap && (panel.snowWidth !== stripWidth || panel.snowDpr !== dpr))) {
          panel.snowcap = createSnowcap(panel.snow, stripWidth, dpr);
          panel.snowWidth = stripWidth;
          panel.snowDpr = dpr;

          panel.snowDirty = false;
        }
        if (panel.snowcap) decor.drawImage(panel.snowcap, panel.snowLeft, panel.top - 10, stripWidth, 22);
      }
    };

    const drawWetEdges = () => {
      for (const panel of panels) {
        const edgeWidth = panel.right - panel.left;
        const sheen = decor.createLinearGradient(panel.left, 0, panel.right, 0);
        sheen.addColorStop(0, 'rgba(175, 215, 255, 0)');
        sheen.addColorStop(0.25, 'rgba(190, 225, 255, 0.18)');
        sheen.addColorStop(0.58, 'rgba(235, 248, 255, 0.52)');
        sheen.addColorStop(1, 'rgba(175, 215, 255, 0)');
        decor.fillStyle = sheen;
        decor.fillRect(panel.left + 8, panel.top - 0.6, Math.max(0, edgeWidth - 16), 0.8);
        decor.globalAlpha = 0.22;
        decor.fillRect(panel.left + 10, panel.top + 0.6, Math.max(0, edgeWidth - 20), 1.3);
        decor.globalAlpha = 1;
      }
    };

    const drawRunoff = (elapsed) => {
      for (const panel of panels) {
        if (!panel.wave) continue;
        for (let side = 0; side < 2; side += 1) {
          panel.water[side] = Math.max(0, panel.water[side] - elapsed * 0.025);
          if (panel.water[side] >= 2.2 && runoff.length < 16) {
            panel.water[side] -= 2.2;
            runoff.push({ panel: panel.element, side, age: 0 });
          }
        }
      }
      decor.save();
      decor.lineCap = 'round';
      for (let i = runoff.length - 1; i >= 0; i -= 1) {
        const drop = runoff[i];
        const panel = panels.find((item) => item.element === drop.panel);
        drop.age += elapsed;
        if (!panel || drop.age > 1.65) {
          runoff.splice(i, 1);
          continue;
        }
        const { offset, velocity, forming } = runoffMotion(drop.age);
        const inset = drop.side === 0 ? panel.insetLeft : panel.insetRight;
        const x = drop.side === 0 ? panel.left + 10 : panel.right - 10;
        // Elliptical rounded corner: start on its actual outline at the drip's x.
        const cornerY = inset * (1 - Math.sqrt(Math.max(0, 1 - (1 - Math.min(1, 10 / inset)) ** 2)));
        const origin = panel.top + cornerY;
        const y = origin + offset;
        const tail = Math.min(22, velocity * 0.035) * forming;
        const alpha = Math.min(0.55, forming * 0.55) * Math.min(1, (1.65 - drop.age) / 0.3);
        const gradient = decor.createLinearGradient(0, y - tail - 1, 0, y + 2);
        gradient.addColorStop(0, 'rgba(180, 220, 255, 0)');
        gradient.addColorStop(1, `rgba(215, 240, 255, ${alpha})`);
        decor.strokeStyle = gradient;
        decor.lineWidth = 0.9;
        decor.beginPath();
        decor.moveTo(x, Math.max(origin, y - tail));
        decor.lineTo(x, y);
        decor.stroke();
        decor.fillStyle = `rgba(215, 240, 255, ${alpha})`;
        decor.beginPath();
        decor.ellipse(x, y, 0.8 * forming, (1.2 + Math.min(1.4, velocity / 300)) * forming, 0, 0, TAU);
        decor.fill();
      }
      decor.restore();
    };

    const draw = (elapsed) => {
      context.clearRect(0, 0, width, height);
      decor.clearRect(0, 0, width, height);
      if (!width || !height) return;
      const movement = motion.matches ? 0.12 : independentMotion || playbackRef.current.isPlaying ? 1 : 0.55;
      const step = elapsed * movement;
      phase += step;
      const strength = intensityRef.current;

      if (ambient) {
        ambient.draw(context, decor, width, height, elapsed, step, phase, strength);
        for (const rect of protectedRects) {
          decor.clearRect(rect.left - 1, rect.top - 1, rect.width + 2, rect.height + 2);
        }
        return;
      }
      const baseCount = preset === 'snow' ? 120 : 90;
      const desiredCount = Math.min(MAX_PARTICLES, Math.round(baseCount * strength));
      while (particles.length < desiredCount) particles.push(resetParticle({}, true));
      if (particles.length > desiredCount) particles.length = desiredCount;
      for (const particle of particles) {
        const oldX = particle.x;
        const oldY = particle.y;
        const speed = particle.speed;
        {
          const rain = preset === 'rain';
          const layer = RAIN_LAYERS[particle.layer];
          if (preset === 'snow') {
            const swayPhase = phase * particle.swayRate + particle.seed;
            particle.x += 5 * step + particle.sway * (Math.sin(swayPhase) - Math.sin(swayPhase - step * particle.swayRate));
          } else {
            particle.x += (rain ? layer.speed * 0.19 : 15 + Math.sin(phase + particle.seed) * 22) * speed * step;
          }
          particle.y += (rain ? layer.speed : 17 + particle.layer * 14) * speed * step;
          if (rain || preset === 'snow') {
            let hit = null;
            let hitX = 0;
            for (const panel of panels) {
              const position = (particle.x - panel.snowLeft) / Math.max(1, panel.snowRight - panel.snowLeft);
              const top = panel.top - (preset === 'snow' ? snowHeight(panel.snow, position) : 0);
              if (oldY > top || particle.y < top || particle.y === oldY) continue;
              const x = oldX + (particle.x - oldX) * (top - oldY) / (particle.y - oldY);
              const left = preset === 'snow' ? panel.snowLeft : rain ? panel.left + panel.insetLeft : panel.left;
              const right = preset === 'snow' ? panel.snowRight : rain ? panel.right - panel.insetRight : panel.right;
              if (x >= left && x <= right) {
                hit = panel;
                hitX = x;
                break;
              }
            }
            if (hit) {
              if (rain && ripples.length < MAX_RIPPLES) ripples.push({ panel: hit.element, x: hitX - hit.left, age: 0, count: Math.random() < 0.5 ? 2 : 3, seed: Math.random() });
              if (rain && hit.wave) {
                const side = (hitX - hit.left) < (hit.right - hit.left) / 2 ? 0 : 1;
                hit.water[side] = Math.min(6, hit.water[side] + random(0.7, 1.1));
              }
              if (preset === 'snow') {
                const panelWidth = Math.max(1, hit.snowRight - hit.snowLeft);
                depositSnow(hit.snowTarget, (hitX - hit.snowLeft) / panelWidth,
                  random(0.7, 1.5) * strength, random(18, 38) / panelWidth);
                hit.snowDirty = true;
              }

              resetParticle(particle);
              continue;
            }
          }
        }
        if (particle.x < -24 || particle.x > width + 24 || particle.y < -24 || particle.y > height + 24) {
          resetParticle(particle);

          continue;
        }
        context.globalAlpha = 1;
        if (preset === 'rain') {
          const layer = RAIN_LAYERS[particle.layer];
          const scale = layer.length / 42;
          context.globalAlpha = rainOpacity * layer.opacity;
          context.drawImage(weather.rain[particle.layer], particle.x - 12 * scale, particle.y - 46 * scale, 20 * scale, 56 * scale);
        } else if (preset === 'snow') {
          const radius = particle.size;
          context.globalAlpha = 0.5 + particle.layer * 0.18;
          context.drawImage(weather.snow[particle.layer], particle.x - radius, particle.y - radius, radius * 2, radius * 2);

        }
      }
      context.globalAlpha = 1;
      if (preset === 'rain') {
        drawWetEdges();
        drawRunoff(step);
      }
      for (let i = ripples.length - 1; i >= 0; i -= 1) {
        const ripple = ripples[i];
        ripple.age += elapsed;
        const panel = panels.find((item) => item.element === ripple.panel);
        if (!panel || ripple.age >= 0.2) {
          ripples.splice(i, 1);
          continue;
        }
        const progress = ripple.age / 0.2;
        decor.fillStyle = `rgba(210, 237, 255, ${0.75 * (1 - progress) ** 2})`;
        for (let j = 0; j < ripple.count; j += 1) {
          const direction = (j / (ripple.count - 1) - 0.5) * 2;
          const x = panel.left + ripple.x + direction * (3 + ripple.seed * 3) * progress;
          const y = panel.top - Math.sin(progress * Math.PI) * (3 + (j % 2) * 2);
          decor.beginPath();
          decor.arc(x, y, 0.65 * (1 - progress * 0.5), 0, TAU);
          decor.fill();
        }
      }
      if (preset === 'snow') drawSnow(elapsed);

      for (const rect of protectedRects) {
        decor.clearRect(rect.left - 1, rect.top - 1, rect.width + 2, rect.height + 2);
      }
    };

    const tick = (now) => {
      frame = 0;
      if (disposed || isPageHidden()) return;
      const interval = 1000 / (motion.matches || isPageBlurred() ? 30 : 60);
      if (lastDraw === null || now - lastDraw >= interval - 0.75) {
        const elapsed = lastDraw === null ? 0 : Math.min((now - lastDraw) / 1000, 0.1);
        lastDraw = now;
        measure(now);
        draw(elapsed);
      }
      frame = window.requestAnimationFrame(tick);
    };
    const restart = () => {
      window.cancelAnimationFrame(frame);
      frame = 0;
      lastDraw = null;
      if (!disposed && !isPageHidden()) frame = window.requestAnimationFrame(tick);
    };

    measure(performance.now());
    const count = ambient ? 0 : 90;
    for (let i = 0; i < count; i += 1) particles.push(resetParticle({}, true));
    const unsubscribe = subscribeAppearance(readColors);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(onGeometryChange) : null;
    observer?.observe(canvas);
    const surfaceSelector = 'footer.liquid-glass-panel, .my-wave-card';
    const containsSurface = (node) => node.nodeType === 1 && (
      node.matches(surfaceSelector) || node.querySelector(surfaceSelector)
      || panels.some((panel) => node === panel.element || node.contains(panel.element))
    );
    // React removes or hides cards between frames; invalidate their cached geometry
    // immediately instead of leaving decorations until the next periodic measure.
    const surfaceObserver = new MutationObserver((records) => {
      if (records.some((record) => record.type === 'attributes'
        ? containsSurface(record.target)
        : [...record.addedNodes, ...record.removedNodes].some(containsSurface))) onGeometryChange();
    });
    if (surfacesEnabled) surfaceObserver.observe(document.body, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'],
    });
    window.addEventListener('resize', onGeometryChange);
    document.addEventListener('scroll', onGeometryChange, { capture: true, passive: true });
    document.addEventListener('visibilitychange', restart);
    motion.addEventListener('change', restart);
    restart();

    return () => {
      disposed = true;
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      surfaceObserver.disconnect();
      window.removeEventListener('resize', onGeometryChange);
      document.removeEventListener('scroll', onGeometryChange, true);
      document.removeEventListener('visibilitychange', restart);
      motion.removeEventListener('change', restart);
      unsubscribe();
      context.clearRect(0, 0, width, height);
      decor.clearRect(0, 0, width, height);
      particles.length = 0;
      ripples.length = 0;

      runoff.length = 0;
      protectedRects = [];
      panels = [];
      ambient?.setPanels(panels);
    };
  }, [preset, surfacesEnabled]);

  return (
    <>
      <canvas
        ref={decorationRef}
        style={{ position: 'fixed', inset: 0, zIndex: 101, width: '100%', height: '100%', pointerEvents: 'none' }}
        aria-hidden="true"
      />
      {createPortal(
        <canvas
          ref={canvasRef}
          style={{ position: 'fixed', inset: 0, zIndex: 100, width: '100%', height: '100%', pointerEvents: 'none' }}
          aria-hidden="true"
        />,
        document.body,
      )}
    </>
  );
}

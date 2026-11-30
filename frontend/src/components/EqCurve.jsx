import { useEffect, useRef, useState } from 'react';
import { isPageHidden } from '../lib/page-activity';
import { subscribeAppearance } from '../lib/appearance';
import { EQ_FREQS, EQ_LIMIT } from '../lib/audio-fx';

const LAYERS = 7;
const GAP = 3;
const TAU = Math.PI * 2;
const PAD_X = 34;
const PAD_TOP = 26;
const PAD_BOTTOM = 28;
const BANDS = EQ_FREQS.length;
const freqLabel = (f) => (f >= 1000 ? `${f / 1000}к` : String(f));

// Плавная кривая через точки (Catmull-Rom), u от 0 до BANDS - 1.
function spline(values, u) {
  const i = Math.max(0, Math.min(values.length - 2, Math.floor(u)));
  const t = u - i;
  const p0 = values[Math.max(0, i - 1)];
  const p1 = values[i];
  const p2 = values[i + 1];
  const p3 = values[Math.min(values.length - 1, i + 2)];
  return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
}

// Эквалайзер в виде точечной волны, как на главном экране: тяните точки вверх и вниз.
export default function EqCurve({ gains, enabled, onChange }) {
  const canvasRef = useRef(null);
  const stateRef = useRef({ gains, enabled, active: -1 });
  const dragRef = useRef(null);
  const [, force] = useState(0);

  useEffect(() => { stateRef.current.gains = gains; stateRef.current.enabled = enabled; }, [gains, enabled]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!context) return undefined;
    let width = 0;
    let height = 0;
    let frame = 0;
    let last = null;
    let phase = 0;
    let disposed = false;
    let visible = true;
    let neon = '183, 163, 255';

    const rgb = (color, fallback) => {
      const probe = document.createElement('canvas').getContext('2d');
      if (!probe) return fallback;
      probe.canvas.width = probe.canvas.height = 1;
      probe.fillStyle = color;
      probe.fillRect(0, 0, 1, 1);
      return Array.from(probe.getImageData(0, 0, 1, 1).data).slice(0, 3).join(', ');
    };

    const xOf = (i) => PAD_X + (i * (width - PAD_X * 2)) / (BANDS - 1);
    const yOf = (gain) => PAD_TOP + (height - PAD_TOP - PAD_BOTTOM) / 2 * (1 - gain / EQ_LIMIT);

    const draw = (elapsed) => {
      if (disposed || isPageHidden() || !visible || !width || !height) return;
      const { gains: values, enabled: on, active } = stateRef.current;
      phase += elapsed * (on ? 0.9 : 0.25);
      context.clearRect(0, 0, width, height);
      const cy = yOf(0);
      const mul = on ? 1 : 0.35;
      const points = Math.max(2, Math.ceil((width - PAD_X * 2) / GAP));

      // Нулевая линия
      context.fillStyle = `rgba(255, 255, 255, ${0.1 * mul + 0.04})`;
      context.beginPath();
      for (let x = PAD_X; x <= width - PAD_X; x += 8) { context.moveTo(x + 0.8, cy); context.arc(x, cy, 0.8, 0, TAU); }
      context.fill();

      // Слои волн: дальние тусклые и «дышащие», ближний слой точно повторяет кривую.
      for (let layer = 0; layer < LAYERS; layer += 1) {
        const depth = (layer + 1) / LAYERS;
        const main = layer === LAYERS - 1;
        const sign = layer % 2 === 0 ? 1 : -1;
        const speed = Math.sin(layer * 1.7) * 0.6 + 1.1;
        const wobble = on ? (3 + (LAYERS - layer) * 1.6) : 1.5;
        const scale = main ? 1 : 0.35 + depth * 0.5;
        const radius = main ? 1.7 : 0.8 + depth * 0.6;
        const opacity = (main ? 0.95 : 0.05 + depth * 0.32) * (on ? 1 : 0.5);
        context.fillStyle = `rgba(${neon}, ${opacity})`;
        context.shadowColor = `rgba(${neon}, ${opacity * 0.65})`;
        context.shadowBlur = main ? 6 : 4;
        context.beginPath();
        for (let p = 0; p <= points; p += 1) {
          const fraction = p / points;
          const x = PAD_X + fraction * (width - PAD_X * 2);
          const edge = Math.sin(fraction * Math.PI);
          const curveY = yOf(spline(values, fraction * (BANDS - 1)));
          const wave = main ? 0 : Math.sin(fraction * TAU * (1 + layer * 0.35) + phase * sign * speed) * wobble * (0.4 + edge * 0.6);
          const y = cy + (curveY - cy) * scale + wave;
          const dot = radius * (0.35 + edge * 0.65);
          context.moveTo(x + dot, y);
          context.arc(x, y, dot, 0, TAU);
        }
        context.fill();
      }
      context.shadowBlur = 0;

      // Ручки полос
      context.font = '11px system-ui, sans-serif';
      context.textAlign = 'center';
      for (let i = 0; i < BANDS; i += 1) {
        const x = xOf(i);
        const y = yOf(values[i]);
        const hot = i === active;
        context.fillStyle = `rgba(255, 255, 255, ${hot ? 0.8 : 0.45})`;
        context.fillText(freqLabel(EQ_FREQS[i]), x, height - 8);
        context.shadowColor = `rgba(${neon}, 0.9)`;
        context.shadowBlur = hot ? 14 : 8;
        context.fillStyle = `rgba(${neon}, ${(hot ? 1 : 0.85) * (on ? 1 : 0.5)})`;
        context.beginPath();
        context.arc(x, y, hot ? 6 : 4, 0, TAU);
        context.fill();
        context.shadowBlur = 0;
        context.fillStyle = 'rgba(255, 255, 255, 0.95)';
        context.beginPath();
        context.arc(x, y, hot ? 2.2 : 1.4, 0, TAU);
        context.fill();
        if (hot) {
          const g = values[i];
          context.fillStyle = 'rgba(255, 255, 255, 0.9)';
          context.fillText(`${g > 0 ? '+' : ''}${g} дБ`, x, Math.max(PAD_TOP - 8, y - 14));
        }
      }
      context.textAlign = 'left';
      context.fillStyle = 'rgba(255, 255, 255, 0.35)';
      context.fillText(`+${EQ_LIMIT}`, 2, yOf(EQ_LIMIT) + 4);
      context.fillText('0', 2, cy + 4);
      context.fillText(`−${EQ_LIMIT}`, 2, yOf(-EQ_LIMIT) + 4);
    };

    const tick = (now) => {
      frame = 0;
      if (disposed || isPageHidden() || !visible) return;
      const elapsed = last === null ? 1 / 60 : Math.min((now - last) / 1000, 0.1);
      last = now;
      draw(elapsed);
      frame = requestAnimationFrame(tick);
    };
    const restart = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      last = null;
      if (disposed || isPageHidden() || !visible) return;
      frame = requestAnimationFrame(tick);
    };
    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      width = Math.max(0, bounds.width);
      height = Math.max(0, bounds.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(0);
    };
    const readColors = ({ theme }) => {
      const style = getComputedStyle(canvas);
      const accent = theme === 'amoled' ? '#c8c8c8'
        : theme.startsWith('gruvbox') ? '#b8bb26'
          : style.getPropertyValue('--appearance-accent').trim() || '#b7a3ff';
      neon = rgb(accent, '183, 163, 255');
    };

    const unsubscribe = subscribeAppearance(readColors);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);
    const seen = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
      const entry = entries.find((item) => item.target === canvas);
      if (!entry || visible === entry.isIntersecting) return;
      visible = entry.isIntersecting;
      restart();
    }) : null;
    seen?.observe(canvas);
    document.addEventListener('visibilitychange', restart);
    resize();
    restart();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      seen?.disconnect();
      document.removeEventListener('visibilitychange', restart);
      unsubscribe();
    };
  }, []);

  const bandAt = (event) => {
    const rect = canvasRef.current.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const step = (rect.width - PAD_X * 2) / (BANDS - 1);
    return Math.max(0, Math.min(BANDS - 1, Math.round((x - PAD_X) / step)));
  };
  const gainAt = (event) => {
    const rect = canvasRef.current.getBoundingClientRect();
    const half = (rect.height - PAD_TOP - PAD_BOTTOM) / 2;
    const y = event.clientY - rect.top - PAD_TOP - half;
    return Math.max(-EQ_LIMIT, Math.min(EQ_LIMIT, Math.round((-y / half) * EQ_LIMIT)));
  };
  const setActive = (index) => { stateRef.current.active = index; };

  const onPointerDown = (event) => {
    if (event.button !== 0) return;
    const index = bandAt(event);
    dragRef.current = { id: event.pointerId, index };
    event.currentTarget.setPointerCapture(event.pointerId);
    setActive(index);
    onChange(index, gainAt(event));
  };
  const onPointerMove = (event) => {
    const drag = dragRef.current;
    if (drag && drag.id === event.pointerId) onChange(drag.index, gainAt(event));
    else setActive(bandAt(event));
  };
  const endDrag = (event) => {
    if (dragRef.current?.id === event.pointerId) dragRef.current = null;
  };

  return (
    <div className="relative">
      <canvas ref={canvasRef} className="block h-[230px] w-full cursor-ns-resize touch-none"
        aria-hidden="true" title="Тяните точки вверх и вниз. Двойной щелчок сбрасывает полосу."
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
        onPointerLeave={() => { if (!dragRef.current) setActive(-1); }}
        onDoubleClick={(event) => onChange(bandAt(event), 0)} />
      {/* Клавиатура и скринридеры: те же полосы обычными ползунками */}
      <div className="sr-only">
        {EQ_FREQS.map((freq, i) => (
          <label key={freq}>{freq} Гц
            <input type="range" min={-EQ_LIMIT} max={EQ_LIMIT} step="1" value={gains[i]}
              onFocus={() => { setActive(i); force((n) => n + 1); }} onBlur={() => setActive(-1)}
              onChange={(event) => onChange(i, Number(event.target.value))} />
          </label>
        ))}
      </div>
    </div>
  );
}

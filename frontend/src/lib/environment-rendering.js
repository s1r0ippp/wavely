const TAU = Math.PI * 2;
export const RAIN_LAYERS = [
  { speed: 290, length: 15, width: 0.7, opacity: 0.32 },
  { speed: 560, length: 25, width: 1.15, opacity: 0.64 },
  { speed: 880, length: 39, width: 2.1, opacity: 0.88 },
];

// Gradients and blur are rasterized once, never applied to the full-screen canvas.
export function createWeatherSprites() {
  const rain = RAIN_LAYERS.map((layer, index) => {
    const sprite = document.createElement('canvas');
    sprite.width = 40;
    sprite.height = 112;
    const brush = sprite.getContext('2d');
    if (!brush) return sprite;
    brush.scale(2, 2);
    const gradient = brush.createLinearGradient(4, 4, 12, 46);
    gradient.addColorStop(0, 'rgba(175, 210, 255, 0)');
    gradient.addColorStop(0.6, 'rgba(175, 215, 255, 0.28)');
    gradient.addColorStop(0.95, 'rgba(205, 235, 255, 0.9)');
    gradient.addColorStop(1, 'rgba(230, 246, 255, 0.6)');
    brush.strokeStyle = gradient;
    if (index === 2) brush.filter = 'blur(0.35px)';
    brush.lineCap = 'round';
    brush.lineWidth = layer.width * 42 / layer.length;
    brush.shadowColor = 'rgba(155, 205, 255, 0.65)';
    brush.shadowBlur = index === 2 ? 2.5 : 1;
    brush.beginPath();
    brush.moveTo(4, 4);
    brush.lineTo(12, 46);
    brush.stroke();
    return sprite;
  });
  const snow = [0.22, 0.06, 0].map((core) => {
    const sprite = document.createElement('canvas');
    sprite.width = sprite.height = 48;
    const brush = sprite.getContext('2d');
    if (!brush) return sprite;
    const gradient = brush.createRadialGradient(24, 24, 0, 24, 24, 24);
    gradient.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
    gradient.addColorStop(core || 0.01, 'rgba(240, 248, 255, 0.85)');
    gradient.addColorStop(0.5, 'rgba(220, 237, 255, 0.32)');
    gradient.addColorStop(1, 'rgba(220, 237, 255, 0)');
    brush.fillStyle = gradient;
    brush.beginPath();
    brush.arc(24, 24, 24, 0, TAU);
    brush.fill();
    return sprite;
  });
  return { rain, snow };
}

export function depositSnow(snow, position, amount, spread) {
  // Fixed-size, normalized profile survives panel resizing and never drops old deposits.
  for (let i = 0; i < snow.length; i += 1) {
    const distance = (i / (snow.length - 1) - position) / spread;
    snow[i] = Math.min(48, snow[i] + amount * Math.exp(-distance * distance / 2));
  }
}

export function panelTopInsets(width, height, leftRadius, rightRadius) {
  const radius = (value) => {
    const text = String(value || '0').split(/\s+/)[0];
    return Math.max(0, Math.min(width / 2, height / 2,
      (parseFloat(text) || 0) * (text.endsWith('%') ? width / 100 : 1)));
  };
  return [leftRadius, rightRadius].map((value) => Math.min(width / 2, Math.max(14, radius(value))));
}

export function easeSnow(current, target, elapsed) {
  const alpha = 1 - Math.exp(-Math.max(0, elapsed) / 0.8);
  let changed = false;
  for (let i = 0; i < current.length; i += 1) {
    const delta = target[i] - current[i];
    if (Math.abs(delta) > 0.0001) {
      current[i] += delta * alpha;
      changed = true;
    }
  }
  return changed && alpha > 0;
}

export function runoffMotion(age) {
  const falling = Math.max(0, age - 0.45);
  return { offset: 12 * falling + 360 * falling * falling, velocity: 12 + 720 * falling,
    forming: Math.min(1, age / 0.45) };
}

export function snowHeight(snow, position) {
  const sample = Math.max(0, Math.min(snow.length - 1, position * (snow.length - 1)));
  const left = Math.floor(sample);
  const amount = snow[left] + (snow[Math.min(left + 1, snow.length - 1)] - snow[left]) * (sample - left);
  const edge = Math.max(0, Math.min(1, position * 16, (1 - position) * 16));
  const taper = edge * edge * (3 - 2 * edge);
  return 8 * (1 - Math.exp(-amount / 8)) * taper;
}

export function createSnowcap(snow, width, dpr) {
  const sprite = document.createElement('canvas');
  sprite.width = Math.max(1, Math.ceil(width * dpr));
  sprite.height = Math.ceil(22 * dpr);
  const brush = sprite.getContext('2d');
  if (!brush) return sprite;
  brush.scale(dpr, dpr);
  const points = [];
  const count = Math.max(2, Math.ceil(width / 10));
  for (let i = 0; i <= count; i += 1) {
    points.push({ x: width * i / count, y: 10 - snowHeight(snow, i / count) });
  }
  const contour = new Path2D();
  contour.moveTo(points[0].x, points[0].y);
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[Math.max(0, i - 1)];
    const b = points[i];
    const c = points[i + 1];
    const d = points[Math.min(points.length - 1, i + 2)];
    contour.bezierCurveTo(b.x + (c.x - a.x) / 6, b.y + (c.y - a.y) / 6,
      c.x - (d.x - b.x) / 6, c.y - (d.y - b.y) / 6, c.x, c.y);
  }
  const body = new Path2D(contour);
  body.lineTo(width, 10);
  body.lineTo(0, 10);
  body.closePath();
  const gradient = brush.createLinearGradient(0, 2, 0, 11);
  gradient.addColorStop(0, '#ffffff');
  gradient.addColorStop(0.45, '#edf6ff');
  gradient.addColorStop(1, '#8babc5');
  brush.fillStyle = gradient;
  brush.shadowColor = 'rgba(5, 15, 30, 0.48)';
  brush.shadowBlur = 3;
  brush.shadowOffsetY = 3;
  brush.fill(body);
  brush.shadowColor = 'transparent';
  brush.strokeStyle = 'rgba(255, 255, 255, 0.95)';
  brush.lineWidth = 0.85;
  brush.stroke(contour);
  // Fade the rim and its shadow too: an empty profile must not leave a white strip.
  const mask = brush.createLinearGradient(0, 0, width, 0);
  for (let i = 0; i <= count; i += 1) {
    const opacity = Math.min(1, snowHeight(snow, i / count) / 0.6);
    mask.addColorStop(i / count, `rgba(255, 255, 255, ${opacity})`);
  }
  brush.globalCompositeOperation = 'destination-in';
  brush.fillStyle = mask;
  brush.fillRect(0, 0, width, 22);
  return sprite;
}

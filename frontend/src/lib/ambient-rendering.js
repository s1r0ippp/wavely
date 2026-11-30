const TAU = Math.PI * 2;
export const MAX_AMBIENT_PARTICLES = 180;
export const MAX_AMBIENT_SETTLED = 40;
export const MAX_AMBIENT_FLASHES = 16;
export const AMBIENT_LAYERS = Object.freeze([
  Object.freeze({ scale: 0.65, speed: 0.65, opacity: 0.32 }),
  Object.freeze({ scale: 1, speed: 1, opacity: 0.52 }),
  Object.freeze({ scale: 1.45, speed: 1.3, opacity: 0.7 }),
]);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function ambientParticleCount(preset, intensity = 1) {
  const base = preset === 'bubbles' ? 24 : preset === 'gold-dust' ? 85 : preset === 'light-rain' ? 65
    : preset === 'fireflies' ? 38 : preset === 'sparks' ? 70 : 55;
  return Math.min(MAX_AMBIENT_PARTICLES, Math.round(base * clamp(Number.isFinite(intensity) ? intensity : 1, 0.25, 2)));
}

export function foliageBounce(age) {
  return age < 0.65 ? Math.abs(Math.sin(Math.max(0, age) * Math.PI / 0.325)) * 3 * Math.exp(-age * 5) : 0;
}
export function foliageFade(age) {
  return clamp((4 - age) / 1.2, 0, 1);
}
export function flatPanelContains(panel, x, margin = 0) {
  return x >= panel.left + panel.insetLeft + margin && x <= panel.right - panel.insetRight - margin;
}

const defaultCanvas = () => document.createElement('canvas');
function spriteCanvas(makeCanvas, width, height) {
  const canvas = makeCanvas();
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

// All gradients, petal folds, veins and soft trails are rasterized only at setup.
export function createAmbientSprites(makeCanvas = defaultCanvas) {
  const glow = (ember) => {
    const canvas = spriteCanvas(makeCanvas, 64, 64);
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;
    const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, ember ? '#fff2bc' : '#ffffbf');
    gradient.addColorStop(0.08, ember ? '#ffd47b' : '#e5ff81');
    gradient.addColorStop(0.24, ember ? 'rgba(255,133,36,0.55)' : 'rgba(199,239,77,0.4)');
    gradient.addColorStop(1, ember ? 'rgba(238,66,12,0)' : 'rgba(139,195,49,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 64, 64);
    return canvas;
  };
  const foliage = (leaf, variant) => {
    const canvas = spriteCanvas(makeCanvas, 64, 64);
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;
    const palette = leaf ? [['#f8d77a', '#c57432', '#84472d'], ['#eeb56a', '#b85d37', '#773b32'], ['#eed58c', '#aaa14c', '#71602e']][variant]
      : ['#ffe5ed', '#eea1be', '#c96b9b'];
    const gradient = ctx.createLinearGradient(12, 16, 49, 46);
    gradient.addColorStop(0, palette[0]);
    gradient.addColorStop(0.48, palette[1]);
    gradient.addColorStop(0.53, palette[0]);
    gradient.addColorStop(1, palette[2]);
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(12, 44);
    if (leaf) {
      ctx.bezierCurveTo(8, 20, 28, 10, 53, 11);
      ctx.bezierCurveTo(51, 37, 37, 53, 12, 44);
    } else {
      ctx.bezierCurveTo(2, 27, 20, 9, 32, 16);
      ctx.bezierCurveTo(39, 6, 58, 16, 48, 31);
      ctx.bezierCurveTo(39, 43, 23, 49, 12, 44);
    }
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = leaf ? 'rgba(92,53,24,0.55)' : 'rgba(255,241,246,0.75)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(12, 44);
    ctx.quadraticCurveTo(30, 31, leaf ? 51 : 38, leaf ? 13 : 21);
    if (leaf) {
      for (let i = 0; i < 4; i += 1) {
        const x = 21 + i * 7;
        const y = 38 - i * 6;
        ctx.moveTo(x, y);
        ctx.lineTo(x - 8, y - 10);
        ctx.moveTo(x, y);
        ctx.lineTo(x + 10, y + 4);
      }
    }
    ctx.stroke();
    return canvas;
  };
  const trail = spriteCanvas(makeCanvas, 64, 16);
  const brush = trail.getContext('2d');
  if (brush) {
    const gradient = brush.createLinearGradient(0, 0, 64, 0);
    gradient.addColorStop(0, 'rgba(200,235,100,0)');
    gradient.addColorStop(1, 'rgba(232,249,151,0.5)');
    brush.fillStyle = gradient;
    brush.beginPath();
    brush.moveTo(0, 8);
    brush.quadraticCurveTo(40, 3, 64, 6);
    brush.lineTo(64, 10);
    brush.quadraticCurveTo(40, 13, 0, 8);
    brush.fill();
  }
  const bubble = spriteCanvas(makeCanvas, 128, 128);
  const rim = bubble.getContext('2d');
  if (rim) {
    const film = rim.createRadialGradient(57, 54, 6, 64, 64, 54);
    film.addColorStop(0, 'rgba(170,225,255,0)');
    film.addColorStop(0.87, 'rgba(180,215,255,0.015)');
    film.addColorStop(0.96, 'rgba(196,230,255,0.13)');
    film.addColorStop(1, 'rgba(240,205,255,0.32)');
    rim.fillStyle = film;
    rim.beginPath();
    rim.arc(64, 64, 54, 0, TAU);
    rim.fill();
    const sheen = rim.createLinearGradient(16, 18, 112, 110);
    sheen.addColorStop(0, 'rgba(244,204,255,0.9)');
    sheen.addColorStop(0.3, 'rgba(160,244,236,0.65)');
    sheen.addColorStop(0.6, 'rgba(255,225,156,0.4)');
    sheen.addColorStop(1, 'rgba(212,166,255,0.8)');
    rim.strokeStyle = sheen;
    rim.lineWidth = 1.2;
    rim.beginPath();
    rim.arc(64, 64, 54, 0, TAU);
    rim.stroke();
    rim.lineCap = 'round';
    for (const [radius, start, end, alpha, lineWidth] of [[50, 3.65, 4.75, 0.85, 2.4], [49, 0.35, 1.15, 0.5, 1.5]]) {
      rim.globalAlpha = alpha;
      rim.lineWidth = lineWidth;
      rim.beginPath();
      rim.arc(64, 64, radius, start, end);
      rim.stroke();
    }
    rim.globalAlpha = 1;
  }
  const gold = spriteCanvas(makeCanvas, 32, 32);
  const dust = gold.getContext('2d');
  if (dust) {
    const halo = dust.createRadialGradient(16, 16, 0, 16, 16, 16);
    halo.addColorStop(0, '#fff3c4');
    halo.addColorStop(0.16, 'rgba(255,218,126,0.95)');
    halo.addColorStop(0.45, 'rgba(223,167,62,0.25)');
    halo.addColorStop(1, 'rgba(223,167,62,0)');
    dust.fillStyle = halo;
    dust.fillRect(0, 0, 32, 32);
  }
  const goldTrail = spriteCanvas(makeCanvas, 32, 8);
  const tail = goldTrail.getContext('2d');
  if (tail) {
    const fade = tail.createLinearGradient(0, 0, 32, 0);
    fade.addColorStop(0, 'rgba(235,185,85,0)');
    fade.addColorStop(1, 'rgba(255,222,145,0.35)');
    tail.fillStyle = fade;
    tail.beginPath();
    tail.moveTo(0, 4);
    tail.lineTo(32, 3);
    tail.lineTo(32, 5);
    tail.closePath();
    tail.fill();
  }
  const lightRain = ['110,239,218', '195,153,249'].map((color) => {
    const canvas = spriteCanvas(makeCanvas, 16, 64);
    const brush = canvas.getContext('2d');
    if (!brush) return canvas;
    const halo = brush.createLinearGradient(0, 0, 16, 0);
    halo.addColorStop(0, `rgba(${color},0)`);
    halo.addColorStop(0.5, `rgba(${color},0.3)`);
    halo.addColorStop(1, `rgba(${color},0)`);
    brush.fillStyle = halo;
    brush.fillRect(0, 8, 16, 48);
    const core = brush.createLinearGradient(0, 8, 0, 56);
    core.addColorStop(0, `rgba(${color},0)`);
    core.addColorStop(0.45, `rgba(${color},0.9)`);
    core.addColorStop(1, `rgba(${color},0)`);
    brush.fillStyle = core;
    brush.fillRect(7, 8, 2, 48);
    return canvas;
  });
  return { firefly: glow(false), ember: glow(true), trail, bubble, gold, goldTrail, lightRain,
    sakura: [foliage(false, 0)], leaves: [0, 1, 2].map((i) => foliage(true, i)) };
}


// Fixed pools: recycling never allocates a particle, trail, contact or flash.
export function createAmbientRenderer(preset, makeCanvas = defaultCanvas, random = Math.random) {
  const sprites = createAmbientSprites(makeCanvas);
  const particles = Array.from({ length: MAX_AMBIENT_PARTICLES }, (_, i) => ({
    layer: i % 3, x: 0, y: 0, age: 0, life: 1, seed: 0, speed: 1, size: 1,
    angle: 0, variant: 0, trailX: 0, trailY: 0, rest: null, restX: 0, restAge: 0,
  }));
  const settled = Array.from({ length: MAX_AMBIENT_SETTLED }, () => ({ active: false, panel: null, x: 0, age: 0, angle: 0, size: 1, variant: 0 }));
  const flashes = Array.from({ length: MAX_AMBIENT_FLASHES }, () => ({ active: false, panel: null, x: 0, age: 0 }));
  let panels = [];
  let width = 0;
  let height = 0;
  let activeCount = 0;
  const foliage = preset === 'sakura' || preset === 'leaves';
  const bubbles = preset === 'bubbles';
  const goldDust = preset === 'gold-dust';
  const lightRain = preset === 'light-rain';
  const findPanel = (element) => {
    for (let i = 0; i < panels.length; i += 1) if (panels[i].element === element) return panels[i];
    return null;
  };
  const flash = (panel, x) => {
    for (const item of flashes) {
      if (item.active) continue;
      item.active = true;
      item.panel = panel.element;
      item.x = x - panel.left;
      item.age = 0;
      break;
    }
  };
  const reset = (p, initial) => {
    p.x = random() * width;
    p.y = initial || preset === 'fireflies' || goldDust ? random() * height
      : preset === 'sparks' || bubbles ? height + 24 : -16;
    p.seed = random() * TAU;
    p.speed = (0.75 + random() * 0.5) * AMBIENT_LAYERS[p.layer].speed;
    p.size = (bubbles ? 22 + random() * 24 : goldDust ? 4 + random() * 3
      : lightRain ? 9 + random() * 6 : foliage ? 10 + random() * 5 : 9 + random() * 5) * AMBIENT_LAYERS[p.layer].scale;
    p.angle = random() * TAU;
    p.variant = Math.floor(random() * (preset === 'leaves' ? 3 : lightRain ? 2 : 1));
    p.age = 0;
    p.life = bubbles ? 22 + random() * 18 : goldDust ? 8 + random() * 8 : 2 + random() * 3;
    p.rest = null;
    p.restAge = 0;
    if (preset === 'sparks' && !initial && panels.length && random() < 0.22) {
      const panel = panels[Math.floor(random() * panels.length)];
      const left = panel.left + panel.insetLeft + 5;
      const right = panel.right - panel.insetRight - 5;
      if (right > left) {
        p.x = random() < 0.5 ? left : right;
        p.y = panel.top - 2;
        flash(panel, p.x);
      }
    }
    p.trailX = p.x;
    p.trailY = p.y;
  };
  const drawFoliage = (ctx, x, y, size, angle, flatten, variant, alpha) => {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.scale(1, flatten);
    ctx.drawImage(sprites[preset][variant], -size / 2, -size / 2, size, size);
    ctx.restore();
  };
  return {
    particles, settled, flashes,
    setPanels(next) {
      panels = next;
      for (const pool of [settled, flashes]) {
        for (const item of pool) {
          if (!item.active) continue;
          const panel = findPanel(item.panel);
          if (!panel || !flatPanelContains(panel, panel.left + item.x, foliage ? item.size / 2 : 0)) item.active = false;
        }
      }
      for (const p of particles) if (p.rest && !findPanel(p.rest)) p.rest = null;
    },
    draw(ctx, decor, nextWidth, nextHeight, elapsed, step, phase, intensity) {
      width = nextWidth;
      height = nextHeight;
      const count = ambientParticleCount(preset, intensity);
      for (let i = activeCount; i < count; i += 1) reset(particles[i], true);
      activeCount = count;
      for (let i = 0; i < count; i += 1) {
        const p = particles[i];
        const layer = AMBIENT_LAYERS[p.layer];
        const oldX = p.x;
        const oldY = p.y;
        p.age += elapsed;
        if (preset === 'fireflies') {
          const rest = p.rest && findPanel(p.rest);
          if (rest) {
            p.restAge += elapsed;
            p.x = rest.left + p.restX;
            p.y = rest.top - 3;
            if (p.restAge > 1.4) {
              p.rest = null;
              p.y -= 10;
            }
          } else {
            p.x += (Math.sin(phase * 0.65 + p.seed) * 15 + Math.cos(phase * 1.3 + p.seed) * 4) * p.speed * step;
            p.y += Math.cos(phase * 0.48 + p.seed) * 12 * p.speed * step;
            if (p.age > 2 && p.restAge === 0) {
              for (const panel of panels) {
                if (Math.abs(p.y - panel.top) < 5 && flatPanelContains(panel, p.x, 6)) {
                  p.rest = panel.element;
                  p.restX = p.x - panel.left;
                  p.restAge = 0.001;
                  break;
                }
              }
            }
          }
        } else if (bubbles) {
          p.x += (Math.sin(phase * 0.35 + p.seed) * 8 + Math.sin(phase * 1.1 + p.seed) * 3) * p.speed * step;
          p.y -= (12 + Math.cos(phase * 0.6 + p.seed) * 2) * p.speed * step;
          p.angle += Math.sin(phase * 0.4 + p.seed) * 0.12 * step;
        } else if (goldDust) {
          p.x += (6 + Math.sin(phase * 0.45 + p.seed) * 8) * p.speed * step;
          p.y += (-4 + Math.cos(phase * 0.55 + p.seed) * 5) * p.speed * step;
        } else if (lightRain) {
          p.x += (3 + Math.sin(phase * 0.25 + p.seed) * 4) * p.speed * step;
          p.y += 72 * p.speed * step;
        } else if (preset === 'sparks') {
          p.x += (Math.sin(phase * 2.4 + p.seed + p.y * 0.014) * 24 + Math.sin(phase * 5 + p.seed) * 8) * p.speed * step;
          p.y -= (65 + 22 * Math.sin(p.seed + p.age)) * p.speed * step;
          for (const panel of panels) {
            if (oldY >= panel.top && p.y < panel.top && flatPanelContains(panel, p.x, 3)) {
              flash(panel, p.x);
              reset(p, false);
              break;
            }
          }
        } else {
          p.x += (12 + Math.sin(phase * 0.8 + p.seed) * 22 + Math.sin(phase * 2 + p.seed) * 4) * p.speed * step;
          p.y += (preset === 'leaves' ? 32 : 25) * p.speed * step;
          p.angle += step * (0.5 + Math.sin(phase + p.seed) * 0.7) * p.speed;
          for (const panel of panels) {
            if (oldY > panel.top || p.y < panel.top || p.y === oldY) continue;
            const x = oldX + (p.x - oldX) * (panel.top - oldY) / (p.y - oldY);
            if (!flatPanelContains(panel, x, p.size / 2)) continue;
            let nearby = 0;
            for (const item of settled) if (item.active && item.panel === panel.element && Math.abs(item.x - (x - panel.left)) < 12) nearby += 1;
            if (nearby < 2) {
              for (const item of settled) {
                if (item.active) continue;
                item.active = true;
                item.panel = panel.element;
                item.x = x - panel.left;
                item.age = 0;
                item.angle = p.angle;
                item.size = p.size;
                item.variant = p.variant;
                break;
              }
            }
            reset(p, false);
            break;
          }
        }
        const margin = bubbles ? p.size : 30;
        if (p.x < -margin || p.x > width + margin || p.y < -margin || p.y > height + margin
          || ((preset === 'sparks' || bubbles || goldDust) && p.age > p.life)) {
          reset(p, false);
          continue;
        }
        if (foliage) {
          drawFoliage(ctx, p.x, p.y, p.size, p.angle, 0.22 + 0.78 * Math.abs(Math.sin(phase * p.speed + p.seed)), p.variant, layer.opacity);
        } else if (bubbles) {
          ctx.save();
          ctx.globalAlpha = layer.opacity * clamp(p.age / 1.5, 0, 1) * clamp((p.life - p.age) / 2, 0, 1);
          ctx.translate(p.x, p.y);
          ctx.rotate(p.angle);
          ctx.drawImage(sprites.bubble, -p.size / 2, -p.size / 2, p.size, p.size);
          ctx.restore();
        } else if (lightRain) {
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = layer.opacity * clamp(p.age / 0.4, 0, 1);
          // Keep the luminous dashes vertical even while their positions drift.
          ctx.drawImage(sprites.lightRain[p.variant], p.x - p.size * 0.16, p.y - p.size / 2, p.size * 0.32, p.size);
          ctx.restore();
        } else {
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          const pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(phase * 1.5 + p.seed)) ** 2;
          ctx.globalAlpha = layer.opacity * (preset === 'fireflies' ? pulse
            : clamp(p.age / (goldDust ? 1.2 : 0.15), 0, 1) * clamp((p.life - p.age) / 1.2, 0, 1) * (goldDust ? pulse : 1));
          const dx = p.x - p.trailX;
          const dy = p.y - p.trailY;
          const length = Math.min(goldDust ? 6 : preset === 'sparks' ? 22 : 12, Math.hypot(dx, dy));
          ctx.translate(p.x, p.y);
          ctx.rotate(Math.atan2(dy, dx));
          if (!p.rest) ctx.drawImage(goldDust ? sprites.goldTrail : preset === 'fireflies' ? sprites.trail : sprites.ember, -length, -p.size * 0.15, length, p.size * 0.3);
          ctx.drawImage(goldDust ? sprites.gold : preset === 'fireflies' ? sprites.firefly : sprites.ember, -p.size / 2, -p.size / 2, p.size, p.size);
          ctx.restore();
        }
        const trailEase = 1 - Math.exp(-step / 0.16);
        p.trailX += (p.x - p.trailX) * trailEase;
        p.trailY += (p.y - p.trailY) * trailEase;
      }
      for (const item of settled) {
        if (!item.active) continue;
        item.age += elapsed;
        const panel = findPanel(item.panel);
        if (!panel || item.age >= 4) {
          item.active = false;
          continue;
        }
        const drift = Math.max(0, item.age - 3);
        const x = panel.left + item.x + drift * 9;
        // Clip to the flat top, never the rounded shoulder or the panel interior.
        decor.save();
        decor.beginPath();
        decor.rect(panel.left + panel.insetLeft, panel.top - 24, panel.right - panel.left - panel.insetLeft - panel.insetRight, 24);
        decor.clip();
        drawFoliage(decor, x, panel.top - 1 - foliageBounce(item.age) - drift * 8, item.size,
          item.angle * Math.exp(-item.age * 9) + drift * 0.6, 0.22 + 0.5 * Math.exp(-item.age * 8) + drift * 0.3,
          item.variant, foliageFade(item.age) * 0.65);
        decor.restore();
      }
      for (const item of flashes) {
        if (!item.active) continue;
        item.age += elapsed;
        const panel = findPanel(item.panel);
        if (!panel || item.age >= 0.24) {
          item.active = false;
          continue;
        }
        decor.save();
        decor.globalCompositeOperation = 'lighter';
        decor.globalAlpha = 0.3 * (1 - item.age / 0.24) ** 2;
        decor.drawImage(sprites.ember, panel.left + item.x - 8, panel.top - 9, 16, 12);
        decor.restore();
      }
    },
  };
}

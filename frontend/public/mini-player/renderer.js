const root = document.getElementById('mini');
// Ничего нельзя выделять, перетаскивать или открывать контекстное меню.
for (const type of ['selectstart', 'dragstart', 'contextmenu']) document.addEventListener(type, (e) => e.preventDefault());
const cover = document.getElementById('cover');
const title = document.getElementById('title');
const artist = document.getElementById('artist');
const seek = document.getElementById('seek');
const timeLabel = document.getElementById('time');
const volume = document.getElementById('volume');
const pin = document.getElementById('pin');
const likeBtn = document.getElementById('like');
const dislikeBtn = document.getElementById('dislike');
const orb = document.getElementById('orb');
const themeSheet = document.getElementById('theme-colors').sheet;
const buttons = [...document.querySelectorAll('[data-action]')];
let state = null;
let dragging = false;
let lastSent = 0;
// Анимации включены всегда: настройка Windows «Эффекты анимации» их не отключает.
const reduceMotion = () => false;
let exitAnimation = null;
let lastEntrance = 0;
// Появление: карточка выезжает снизу, а её части проявляются по очереди.
function playEntrance() {
  const now = performance.now();
  if (now - lastEntrance < 300) return;
  lastEntrance = now;
  exitAnimation?.cancel();
  exitAnimation = null;
  if (reduceMotion()) return;
  root.animate(
    [{ opacity: 0, transform: 'translateY(22px) scale(.95)', transformOrigin: 'bottom right' }, { opacity: 1, transform: 'none', transformOrigin: 'bottom right' }],
    { duration: 400, easing: 'cubic-bezier(.2, .9, .25, 1)' },
  );
  [cover, document.querySelector('.meta'), document.querySelector('.controls'), seek, orb].forEach((element, index) => {
    element?.animate(
      [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }],
      { duration: 360, delay: 70 + index * 55, easing: 'cubic-bezier(.2, .9, .25, 1)', fill: 'backwards' },
    );
  });
}
// Смена трека: название выезжает сбоку, обложка «пружинит».
function playTrackChange() {
  if (reduceMotion()) return;
  document.querySelector('.meta')?.animate(
    [{ opacity: 0, transform: 'translateX(16px)' }, { opacity: 1, transform: 'none' }],
    { duration: 340, easing: 'cubic-bezier(.2, .9, .25, 1)' },
  );
  cover.animate(
    [{ opacity: .25, transform: 'scale(.86)' }, { opacity: 1, transform: 'scale(1)' }],
    { duration: 420, easing: 'cubic-bezier(.3, 1.3, .5, 1)' },
  );
}
// Окно с backgroundThrottling:false не получает visibilitychange, поэтому главный процесс сам говорит,
// показано ли оно. Пока окно скрыто, цикл отрисовки шара полностью остановлен.
let active = true;
let rafId = 0;
let ignoring = true;

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) playEntrance();
});

window.miniPlayer.onActive?.((value) => {
  active = value;
  setIgnore(!value);

  if (active) {
    playEntrance();
    startDrawing();
  }
});
const invoke = (action, value) => window.miniPlayer.command(action, value);
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
buttons.forEach((button) => button.addEventListener('click', () => invoke(button.dataset.action)));
pin.addEventListener('click', () => invoke('lock'));
document.getElementById('close').addEventListener('click', () => {
  closePopup();
  if (reduceMotion()) { invoke('close'); return; }
  exitAnimation?.cancel();
  exitAnimation = root.animate(
    [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(14px) scale(.96)' }],
    { duration: 170, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' },
  );
  exitAnimation.finished.then(() => {
    invoke('close');
    // Окно уже скрыто: снимаем «исчезнувшее» состояние, чтобы при следующем показе карточка была видна.
    setTimeout(() => { exitAnimation?.cancel(); exitAnimation = null; }, 300);
  }, () => {});
});
const volumeV = document.getElementById('volumeV');
const volBtn = document.getElementById('volBtn');
const volpop = document.getElementById('volpop');
const compactBtn = document.getElementById('compact');
let volumeDragging = false;
let lastVolumeSent = 0;
let popupOpen = false;
let popupTimer = 0;
const isCompact = () => root.classList.contains('compact');
function setVolumeUi(value) {
  for (const input of [volume, volumeV]) {
    input.value = value;
    input.style.setProperty('--progress', `${value}%`);
  }
}
function armPopupTimer() {
  clearTimeout(popupTimer);
  if (popupOpen) popupTimer = setTimeout(() => closePopup(), 3500);
}
function closePopup() {
  if (!popupOpen) return;
  popupOpen = false;
  clearTimeout(popupTimer);
  volpop.classList.remove('open');
  invoke('volume-popup', null);
}
// Куда выезжать ползунку: вверх, а если сверху не хватает места на мониторе — вниз.
function popupGoesDown() {
  const POPUP_H = 118, GAP = 10, CARD_BOTTOM = 140, COMPACT_H = 64;
  const cardTop = window.screenY + window.innerHeight - CARD_BOTTOM - COMPACT_H;
  const cardBottom = cardTop + COMPACT_H;
  const availTop = Number.isFinite(screen.availTop) ? screen.availTop : 0;
  const availBottom = availTop + (screen.availHeight || window.innerHeight);
  const fitsUp = cardTop - GAP - POPUP_H >= availTop;
  const fitsDown = cardBottom + GAP + POPUP_H <= availBottom;
  return !fitsUp && fitsDown;
}
function openPopup() {
  if (popupOpen || !isCompact() || root.classList.contains('fading')) return;
  popupOpen = true;
  volpop.classList.toggle('down', popupGoesDown());
  const rect = volBtn.getBoundingClientRect();
  volpop.style.left = `${Math.round(rect.left + rect.width / 2 - 17)}px`;
  requestAnimationFrame(() => {
    if (!popupOpen) return;
    volpop.classList.add('open');

    // Use the popup's layout box; its opening transform temporarily shrinks it.
    invoke('volume-popup', [volpop.offsetLeft, volpop.offsetTop, volpop.offsetWidth, volpop.offsetHeight]);
    setIgnore(false);
  });
  armPopupTimer();
}
function applyVolume(value, force) {
  setVolumeUi(value);
  armPopupTimer();
  const now = performance.now();
  if (force || now - lastVolumeSent > 50 || value <= 0 || value >= 100) {
    lastVolumeSent = now;
    invoke('volume', value / 100);
  }
}
for (const input of [volume, volumeV]) {
  input.addEventListener('pointerdown', (event) => {
    volumeDragging = true;
    input.setPointerCapture(event.pointerId);
    setIgnore(false);
  });
  input.addEventListener('input', () => applyVolume(Number(input.value), false));
  input.addEventListener('change', () => applyVolume(Number(input.value), true));
}
window.addEventListener('pointerup', () => { volumeDragging = false; });
const wheelVolume = (e) => {
  e.preventDefault();
  applyVolume(Math.max(0, Math.min(100, Number(volume.value) + (e.deltaY < 0 ? 5 : -5))), true);
};
volume.addEventListener('wheel', wheelVolume, { passive: false });
volumeV.addEventListener('wheel', wheelVolume, { passive: false });
volBtn.addEventListener('wheel', wheelVolume, { passive: false });
volBtn.addEventListener('click', () => { if (isCompact()) (popupOpen ? closePopup() : openPopup()); });
volpop.addEventListener('pointermove', armPopupTimer);
document.addEventListener('pointerdown', (e) => {
  if (popupOpen && !volpop.contains(e.target) && !volBtn.contains(e.target)) closePopup();
});
compactBtn.addEventListener('click', () => { closePopup(); invoke('compact'); });
seek.addEventListener('pointerdown', () => { dragging = true; seek.classList.add('dragging'); });
window.addEventListener('pointerup', () => { dragging = false; seek.classList.remove('dragging'); });
seek.addEventListener('change', () => {
  if (state?.duration) invoke('seek', Number(seek.value) / 1000 * state.duration);
});
seek.addEventListener('input', () => {
  if (!state?.duration) return;
  const position = Number(seek.value) / 1000 * state.duration;
  seek.style.setProperty('--progress', `${seek.value / 10}%`);
  timeLabel.textContent = fmt(position);
  const now = performance.now();
  if (now - lastSent > 80 || seek.value === seek.max) {
    lastSent = now;
    invoke('seek', position);
  }
});

// ---------- Шар из точек ----------
const BANDS = 24;
let levels = new Float32Array(BANDS); // сглаженные значения 0..1
let target = new Float32Array(BANDS);
let lastLevelsAt = 0;
let angle = 0;
let palette = { accent: [183, 163, 255], text: [237, 240, 250] };
const ctx = orb.getContext('2d');
const POINTS = 170;
const sphere = Array.from({ length: POINTS }, (_, i) => {
  // равномерное распределение точек по сфере (спираль Фибоначчи)
  const y = 1 - (i / (POINTS - 1)) * 2;
  const r = Math.sqrt(1 - y * y);
  const theta = i * 2.399963229728653;
  return { x: Math.cos(theta) * r, y, z: Math.sin(theta) * r, band: i % BANDS };
});
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

function readPalette() {
  const css = getComputedStyle(root);
  const read = (name, fallback) => {
    const value = css.getPropertyValue(name).trim();
    return /^#[0-9a-f]{6}/i.test(value) ? hexToRgb(value) : fallback;
  };
  palette = { accent: read('--accent', palette.accent), text: read('--text', palette.text) };
}

window.miniPlayer.onLevels?.((values) => {
  if (!Array.isArray(values) && !(values instanceof Uint8Array)) return;
  for (let i = 0; i < BANDS; i += 1) target[i] = Math.min(1, Math.max(0, (values[i] || 0) / 255));
  lastLevelsAt = performance.now();
});

let lastFrame = 0;
function draw(now) {
  rafId = 0;
  if (!active) return;
  rafId = requestAnimationFrame(draw);
  if (document.hidden || now - lastFrame < 30) return;
  const dt = Math.min(0.1, (now - lastFrame) / 1000 || 0.033);
  lastFrame = now;
  const playing = !!state?.isPlaying;
  const live = now - lastLevelsAt < 400;
  for (let i = 0; i < BANDS; i += 1) {
    let goal = 0;
    if (playing) goal = live ? target[i] : 0.28 + 0.2 * Math.sin(now / 420 + i * 0.7); // запасная анимация без анализатора
    levels[i] += (goal - levels[i]) * (goal > levels[i] ? 0.5 : 0.14);
  }
  let energy = 0;
  for (let i = 0; i < 6; i += 1) energy += levels[i];
  energy /= 6;
  angle += dt * (0.35 + energy * 1.6);
  root.style.setProperty('--energy', energy.toFixed(3));
  if (isCompact()) return;

  const w = orb.width, c = w / 2, base = w * 0.31;
  ctx.clearRect(0, 0, w, w);
  const cosA = Math.cos(angle), sinA = Math.sin(angle), tilt = 0.45, cosT = Math.cos(tilt), sinT = Math.sin(tilt);
  const projected = sphere.map((p) => {
    const x1 = p.x * cosA + p.z * sinA;
    const z1 = -p.x * sinA + p.z * cosA;
    const y2 = p.y * cosT - z1 * sinT;
    const z2 = p.y * sinT + z1 * cosT;
    const level = levels[p.band];
    const radius = base * (1 + level * 0.55 + energy * 0.15);
    return { sx: c + x1 * radius, sy: c + y2 * radius, depth: (z2 + 1) / 2, level };
  }).sort((a, b) => a.depth - b.depth);

  const glow = ctx.createRadialGradient(c, c, 0, c, c, w * 0.5);
  glow.addColorStop(0, `rgba(${palette.accent.join(',')},${0.1 + energy * 0.3})`);
  glow.addColorStop(1, `rgba(${palette.accent.join(',')},0)`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, w);

  for (const p of projected) {
    const t = Math.min(1, p.level * 1.3 + p.depth * 0.25);
    const rgb = mix(palette.accent, palette.text, t * 0.55);
    const size = (1.1 + p.depth * 1.5 + p.level * 2.2) * (w / 176);
    ctx.globalAlpha = 0.25 + p.depth * 0.75;
    ctx.fillStyle = `rgb(${rgb.join(',')})`;
    ctx.beginPath();
    ctx.arc(p.sx, p.sy, size, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}
function startDrawing() { if (!rafId && active) rafId = requestAnimationFrame(draw); }
startDrawing();

if (!document.startViewTransition) root.classList.add('no-vt');
let lastTrackKey = null;
let viewTarget = null;
let viewTimer = 0;
// Плавная смена режима: контент гаснет, карточка меняет размер, контент проявляется.
function setCompactView(target) {
  if (target === viewTarget) return;
  const first = viewTarget === null;
  viewTarget = target;
  closePopup();
  clearTimeout(viewTimer);
  if (first) { root.classList.toggle('compact', target); return; }
  const apply = () => root.classList.toggle('compact', viewTarget);
  if (!root.classList.contains('no-vt')) { document.startViewTransition(apply); return; }
  root.classList.add('fading');
  viewTimer = setTimeout(() => {
    apply();
    root.classList.remove('fading');
  }, 90);
}

window.miniPlayer.onState((next) => {
  state = next;
  const colors = next.colors;
  const keys = ['background', 'text', 'muted', 'accent', 'border'];
  if (keys.every((key) => /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(colors?.[key]))) {
    while (themeSheet.cssRules.length) themeSheet.deleteRule(0);
    themeSheet.insertRule(`#mini, #volpop { ${keys.map((key) => `--${key}: ${colors[key]}`).join('; ')}; --on-accent: ${next.colors.onAccent || colors.text} }`, 0);
    readPalette();
  }
  root.classList.toggle('playing', next.isPlaying);
  root.classList.toggle('loading', next.isLoading);
  const compact = next.compact === true;
  setCompactView(compact);
  root.classList.toggle('locked', next.locked === true);
  likeBtn.classList.toggle('active', next.liked === true);
  dislikeBtn.classList.toggle('active', next.disliked === true);
  likeBtn.setAttribute('aria-pressed', String(next.liked === true));
  dislikeBtn.setAttribute('aria-pressed', String(next.disliked === true));
  pin.setAttribute('aria-pressed', String(next.locked === true));
  pin.title = next.locked === true ? 'Открепить (разрешить перетаскивание)' : 'Закрепить на месте';
  compactBtn.title = compact ? 'Увеличить' : 'Уменьшить';
  compactBtn.setAttribute('aria-label', compactBtn.title);
  if (!volumeDragging) setVolumeUi(Math.round(next.volume * 100));
  const trackKey = `${next.title}\u0000${next.artist}\u0000${next.cover || ''}`;
  if (lastTrackKey === null) playEntrance();
  else if (trackKey !== lastTrackKey) playTrackChange();
  lastTrackKey = trackKey;
  title.textContent = next.title;
  artist.textContent = next.artist;
  cover.hidden = !next.cover;
  if (next.cover) {
    if (cover.getAttribute('src') !== next.cover) cover.src = next.cover;
  } else cover.removeAttribute('src');
  cover.onerror = () => { cover.hidden = true; };
  const duration = Math.max(0, next.duration);
  seek.disabled = !next.hasTrack || duration <= 0;
  if (!dragging) {
    seek.value = duration ? Math.round(Math.min(duration, next.currentTime) / duration * 1000) : 0;
    seek.style.setProperty('--progress', `${Number(seek.value) / 10}%`);
    timeLabel.textContent = fmt(next.currentTime);
  }
  seek.setAttribute('aria-valuetext', duration ? `${Math.floor(next.currentTime)} из ${Math.floor(duration)} секунд` : 'Нет трека');
});

// Прозрачная часть окна не ловит клики: мышь "видна" окну только над карточкой и ползунком.
function setIgnore(value) {
  if (value === ignoring) return;
  ignoring = value;
  invoke('ignore', value);
}
document.addEventListener('mousemove', (e) => {
  if (volumeDragging) { setIgnore(false); return; }
  setIgnore(!(e.target instanceof Element && e.target.closest('#mini, #volpop.open')));
});
document.documentElement.addEventListener('mouseleave', () => { if (!volumeDragging) setIgnore(true); });

// ---------- Перетаскивание окна ----------
let drag = null;
root.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || root.classList.contains('locked')) return;
  if (!(e.target instanceof Element) || !e.target.closest('#cover, .meta, #orb, #mini')) return;
  if (e.target.closest('button, input')) return;
  drag = { id: e.pointerId, x: e.screenX, y: e.screenY };
  root.setPointerCapture(e.pointerId);
  invoke('drag-start');
});
root.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  invoke('drag-move', { dx: e.screenX - drag.x, dy: e.screenY - drag.y });
});
const endDrag = (e) => {
  if (!drag || (e && e.pointerId !== drag.id)) return;
  drag = null;
  invoke('drag-end');
};
root.addEventListener('pointerup', endDrag);
root.addEventListener('pointercancel', endDrag);
root.addEventListener('lostpointercapture', () => endDrag());

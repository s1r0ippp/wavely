const root = document.getElementById('osd');
const cover = document.getElementById('cover');
const eyebrow = document.getElementById('eyebrow');
const title = document.getElementById('title');
const artist = document.getElementById('artist');
const details = document.getElementById('details');
const icons = document.querySelectorAll('[data-icon]');
const themeSheet = document.getElementById('theme-colors').sheet;
const bar = document.getElementById('volume-bar');
const fill = document.getElementById('volume-fill');
let hideTimer;
let coverRevision = 0;
let shownCover = '';
const thumbnails = new Map();
const labels = { volumeUp: 'Громкость', volumeDown: 'Громкость', next: 'Следующий трек', previous: 'Предыдущий трек', repeat: 'Повтор', stop: 'Воспроизведение' };
const repeatLabels = { off: 'Выключен', one: 'Один трек', all: 'Вся очередь' };
function hide() { clearTimeout(hideTimer); root.classList.remove('visible'); }
window.osd.onPayload((payload) => {
  clearTimeout(hideTimer);
  const volume = payload.action === 'volumeUp' || payload.action === 'volumeDown';
  const compact = volume || payload.action === 'repeat';
  root.className = `${compact ? 'compact' : 'track'} visible`;
  const tokens = ['background', 'text', 'muted', 'accent', 'border'];
  if (tokens.every((key) => /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(payload.colors?.[key]))) {
    while (themeSheet.cssRules.length) themeSheet.deleteRule(0);
    themeSheet.insertRule(`#osd { ${tokens.map((key) => `--${key}: ${payload.colors[key]}`).join('; ')} }`, 0);
  }
  eyebrow.textContent = labels[payload.action];
  title.textContent = volume ? `${payload.volume}%` : compact ? repeatLabels[payload.repeat] : payload.title || 'Трек не выбран';
  artist.textContent = compact ? '' : payload.artist;
  details.textContent = '';
  const selectedIcon = volume ? (payload.volume ? 'volume' : 'muted') : compact ? 'repeat' : payload.action === 'next' ? 'next' : payload.action === 'previous' ? 'previous' : payload.isPlaying ? 'play' : 'pause';
  icons.forEach((node) => { node.classList.toggle('active', node.dataset.icon === selectedIcon); });
  bar.hidden = !volume;
  fill.style.setProperty('width', `${payload.volume}%`);
  cover.hidden = compact;
  const revision = ++coverRevision;
  cover.onload = () => { cover.classList.remove('unavailable'); };
  cover.onerror = () => { cover.classList.add('unavailable'); };
  const sameCover = shownCover === payload.cover && Boolean(cover.getAttribute('src'));
  if (!sameCover) {
    cover.classList.add('unavailable');
    cover.removeAttribute('src');
    shownCover = payload.cover || '';
  }
  if (!compact && payload.cover && !sameCover) {
    const url = payload.cover;
    const cached = thumbnails.get(url);
    if (cached) { cover.src = cached; cover.classList.remove('unavailable'); }
    else if (window.osd.artwork) {
      window.osd.artwork(url).then((result) => {
        if (!result?.ok || !result.dataUrl?.startsWith('data:image/png;base64,')) return;
        if (thumbnails.size >= 32) thumbnails.delete(thumbnails.keys().next().value);
        thumbnails.set(url, result.dataUrl);
        if (revision !== coverRevision) return;
        cover.src = result.dataUrl;
        cover.classList.remove('unavailable');
      }).catch(() => {
        if (revision === coverRevision) cover.src = url;
      });
    } else cover.src = url;
  }
  hideTimer = setTimeout(hide, 2000);
});
window.osd.onHide(hide);

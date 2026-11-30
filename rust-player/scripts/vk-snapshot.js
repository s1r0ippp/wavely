// Constant native-evaluated snapshot. No IPC, page scripts, tokens or body diagnostics.
JSON.stringify((() => {
  const pick = (root, selectors) => {
    for (const selector of selectors) {
      const text = root.querySelector(selector)?.textContent?.trim();
      if (text) return text.slice(0, 1000);
    }
    return '';
  };
  const artwork = (root) => {
    const img = root.querySelector('img');
    const candidates = [img?.currentSrc, img?.getAttribute('data-src'), img?.getAttribute('src')];
    for (const el of Array.from(root.querySelectorAll('[style*="background"], [class*="Image"], [class*="Avatar"], [class*="cover"]')).slice(0, 20)) {
      const match = /url\(["']?([^"')]+)["']?\)/.exec(getComputedStyle(el).backgroundImage || '');
      if (match) candidates.push(match[1]);
    }
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const url = new URL(candidate, location.href);
        if (url.protocol === 'https:' && !url.username && !url.password) return url.href.slice(0, 4096);
      } catch {}
    }
    return '';
  };
  // Login footer links alone do not mean the playlist requires authentication.
  if (document.querySelector('input[type="password"], #login_form, form[action*="/login"], form[action*="/authorize"], input[name="captcha_key"], iframe[src*="captcha"]')) {
    return { auth: true, rows: [] };
  }
  const nodes = Array.from(document.querySelectorAll('[data-audio], .audio_row, [data-testid="audio-row"], [data-testid="audio-track"], [class*="AudioCellCompositeRowsLayout__root"]')).slice(0, 2000);
  const rows = nodes.map(node => {
    const modern = /AudioCellCompositeRowsLayout__root/.test(node.className || '');
    const lines = modern ? (node.innerText || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
    const durationLine = lines.find(s => /^\d+:\d{2}(?::\d{2})?$/.test(s)) || '';
    const metadata = lines.filter(s => s !== durationLine && !/^(?:explicit|e|play|pause|играть|пауза|слушать)$/i.test(s));
    const structured = modern && metadata.length >= 2 && metadata.length <= 8 && !metadata.some(s => /^(?:реклама|advertisement|ad|sponsored)$/i.test(s));
    // Only metadata tuple fields are returned; discard stream URLs and access data.
    let raw;
    try { raw = JSON.parse(node.getAttribute('data-audio') || 'null'); } catch {}
    const audio = Array.isArray(raw)
      ? { id: raw[0], owner_id: raw[1], title: raw[3], artist: raw[4], duration: raw[5], cover: raw[14] }
      : raw && { id: raw.id, owner_id: raw.owner_id, title: raw.title, artist: raw.artist || raw.performer, duration: raw.duration, cover: raw.cover };
    return {
      audio,
      id: (node.getAttribute('data-full-id') || node.getAttribute('data-audio-id') || '').slice(0, 100),
      title: pick(node, ['.audio_row__title_inner', '.audio_row__title', '[data-testid="audio-title"]', '[data-testid="track-title"]', '[class*="AudioCell__title"]', '[class*="SimpleCell__content"]']) || (structured ? metadata[0].slice(0, 1000) : ''),
      artist: pick(node, ['.audio_row__performers', '.audio_row__performer', '[data-testid="audio-artist"]', '[data-testid="track-artist"]', '[class*="AudioCell__artist"]', '[class*="SimpleCell__subtitle"]']) || (structured ? metadata.slice(1).join(' ').replace(/\s+([,;])/g, '$1').slice(0, 1000) : ''),
      duration: pick(node, ['.audio_row__duration', '[data-testid="audio-duration"]', '[data-testid="track-duration"]']) || durationLine,
      cover: artwork(node)
    };
  });
  let expanded = false;
  let total = 0;
  if (nodes.length) {
    for (const button of Array.from(document.querySelectorAll('button, [role="button"], a, [tabindex]')).slice(0, 4000)) {
      const label = (button.innerText || button.textContent || button.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (label.length > 60 || !/^(?:(?:показать|загрузить|смотреть|открыть)\s+(?:вс[её]|ещ[её]|больше)|ещ[её]\s*\d+|вс[её]\s+(?:треки|песни|аудиозаписи|\d+)|show\s+(?:more|all)|load\s+more)(?:\s+(?:треки|песни|аудиозаписи|аудио|tracks))?(?:\s*\(?\d+\)?)?$/i.test(label)) continue;
      const digits = label.match(/\d+/);
      if (digits) total = Math.max(total, Number(digits[0]));
      const href = button.getAttribute('href');
      if (button.disabled || button.getAttribute('aria-disabled') === 'true' || button.getAttribute('data-wavely-expanded') === 'true' || (href && href !== '#') || button.closest('form, [role="dialog"], [class*="advert"], [class*="Advert"]') || !button.getClientRects().length || getComputedStyle(button).visibility === 'hidden') continue;
      button.setAttribute('data-wavely-expanded', 'true');
      button.scrollIntoView({ block: 'center' });
      button.click();
      expanded = true;
      break;
    }
  }
  if (!total) {
    const found = /(\d[\d\s\u00a0]*)\s*(?:аудиозапис|трек|песен|песни|композиц)/i.exec((document.body?.innerText || '').slice(0, 20000));
    if (found) total = Number(found[1].replace(/\D/g, '')) || 0;
  }
  if (total < nodes.length) total = 0;
  const title = pick(document, ['.audio_pl__title', '.AudioPlaylistSnippet__title', '[data-testid="playlist-title"]', 'h1']) || document.querySelector('meta[property="og:title"]')?.content?.slice(0, 1000) || '';
  const header = document.querySelector('[class*="MusicPlaylistPageContent__header"], .audio_pl__cover, .AudioPlaylistSnippet__cover, [data-testid="playlist-cover"]');
  const cover = header ? artwork(header) : document.querySelector('meta[property="og:image"]')?.content || '';
  const candidates = new Set([document.scrollingElement]);
  for (const row of nodes) {
    for (let node = row.parentElement; node; node = node.parentElement) candidates.add(node);
  }
  for (const node of Array.from(document.querySelectorAll('main, [role="main"], div, section')).slice(0, 10000)) {
    if (node.scrollHeight > node.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(node).overflowY)) candidates.add(node);
  }
  let moved = expanded;
  for (const node of candidates) {
    if (!node || node.clientHeight <= 0 || node.scrollHeight <= node.clientHeight + 2) continue;
    if (node !== document.scrollingElement && !/auto|scroll/.test(getComputedStyle(node).overflowY)) continue;
    const before = node.scrollTop;
    node.scrollTop = Math.min(node.scrollHeight, before + Math.max(200, node.clientHeight * 0.8));
    moved = moved || node.scrollTop !== before;
  }
  return { auth: false, rows, title, cover, total, moved, expanded };
})());

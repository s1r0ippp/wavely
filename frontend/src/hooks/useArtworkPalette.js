import { useEffect } from 'react';
import { APPEARANCE_EVENT, readAppearance } from '../lib/appearance';

export function paletteFromPixels(pixels) {
  let red = 0, green = 0, blue = 0, weight = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const saturation = Math.max(r, g, b) - Math.min(r, g, b);
    const w = 1 + saturation / 64;
    red += r * w; green += g * w; blue += b * w; weight += w;
  }
  if (!weight) return null;
  const base = [red / weight, green / weight, blue / weight];
  const tint = (amount, lift = 0) => `rgb(${base.map((value) => Math.round(Math.min(255, value * amount + lift))).join(', ')})`;
  return {
    background: tint(0.065, 5), surface: tint(0.13, 12), panel: tint(0.19, 16),
    border: tint(0.3, 28), accent: tint(0.45, 135),
    text: tint(0.07, 230), muted: tint(0.22, 140), 'on-accent': tint(0.08, 10),
  };
}

export default function useArtworkPalette(cover, theme) {
  useEffect(() => {
    const root = document.documentElement;
    const names = ['background', 'surface', 'panel', 'border', 'accent', 'text', 'muted', 'on-accent'];
    const notify = () => window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT, { detail: readAppearance() }));
    const clear = () => {
      for (const name of names) root.style.removeProperty(`--artwork-${name}`);
    };
    clear();
    notify();
    if (theme !== 'default' || !cover) return undefined;
    let alive = true;
    let fallbackStarted = false;
    let fallbackTimer;
    const applyPixels = (pixels) => {
      if (!alive) return false;
      const palette = paletteFromPixels(pixels);
      if (!palette) return false;
      for (const [name, value] of Object.entries(palette)) root.style.setProperty(`--artwork-${name}`, value);
      clearTimeout(fallbackTimer);
      notify();
      return true;
    };
    const fallback = async () => {
      if (!alive || fallbackStarted || !window.api?.artworkPixels) return;
      fallbackStarted = true;
      try {
        const result = await window.api.artworkPixels(cover);
        if (result?.ok && Array.isArray(result.pixels) && result.pixels.length === 24 * 24 * 4) applyPixels(result.pixels);
      } catch { /* Keep the theme usable if the artwork server is unavailable. */ }
    };
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      if (!alive) return;
      try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 24;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) { fallback(); return; }
        context.drawImage(image, 0, 0, 24, 24);
        if (!applyPixels(context.getImageData(0, 0, 24, 24).data)) fallback();
      } catch {
        fallback();
      }
    };
    image.onerror = fallback;
    fallbackTimer = setTimeout(fallback, 2500);
    image.src = cover;
    return () => { alive = false; clearTimeout(fallbackTimer); image.onload = image.onerror = null; clear(); };
  }, [cover, theme]);
}

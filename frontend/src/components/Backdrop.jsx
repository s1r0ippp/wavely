import { useEffect, useState } from 'react';
import { readBackground, subscribeBackground } from '../lib/background-store';

// Track artwork never replaces a static theme; only an explicitly uploaded image does.
export default function Backdrop({ cover = '', theme = 'default' }) {
  const [source, setSource] = useState(null);
  useEffect(() => {
    let alive = true;
    let revision = 0;
    let objectUrl = null;
    const refresh = async () => {
      const current = ++revision;
      try {
        const blob = await readBackground();
        if (!alive || current !== revision) return;
        const nextUrl = blob ? URL.createObjectURL(blob) : null;
        const previousUrl = objectUrl;
        objectUrl = nextUrl;
        setSource(nextUrl);
        if (previousUrl) URL.revokeObjectURL(previousUrl);
      } catch {
        // A blocked database must not prevent the static theme from rendering.
      }
    };
    const unsubscribe = subscribeBackground(refresh);
    refresh();
    return () => {
      alive = false;
      unsubscribe();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, []);

  const image = source || (theme === 'default' ? cover : '');
  return (
    <div className={`app-backdrop app-backdrop-${source ? 'custom' : image ? 'artwork' : 'static'} pointer-events-none absolute inset-0 overflow-hidden`} aria-hidden="true">
      {image && <img src={image} alt="" className="app-backdrop-image" />}
      {!source && image && <div className="app-backdrop-glass" />}
    </div>
  );
}

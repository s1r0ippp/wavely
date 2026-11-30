import { memo, useEffect, useRef, useState } from 'react';
import { IconNote } from './Icons';

function CoverImage({ src }) {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState('loading');
  const [resolvedSource, setResolvedSource] = useState(src);
  const timer = useRef(null);
  const generation = useRef(0);
  const mounted = useRef(true);
  const fallbackPending = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; clearTimeout(timer.current); };
  }, []);

  const retry = (event) => {
    event.preventDefault();
    event.stopPropagation();
    clearTimeout(timer.current);
    generation.current += 1;
    fallbackPending.current = false;
    setResolvedSource(src);
    setStatus('loading');
    setAttempt(0);
  };
  const scheduleRetry = () => {
    clearTimeout(timer.current);
    if (attempt < 2) {
      timer.current = setTimeout(() => {
        setStatus('loading');
        setAttempt((value) => value + 1);
      }, attempt === 0 ? 1000 : 3000);
    } else setStatus('error');
  };
  const failed = async () => {
    if (fallbackPending.current) return;
    if (window.api?.runtime !== 'tauri' || !window.api?.artworkPixels || resolvedSource !== src) {
      scheduleRetry(); return;
    }
    const revision = generation.current;
    fallbackPending.current = true;
    try {
      const result = await window.api.artworkPixels(src);
      if (!mounted.current || revision !== generation.current) return;
      if (result?.ok && result.dataUrl?.startsWith('data:image/png;base64,')) {
        setResolvedSource(result.dataUrl);
        setStatus('loading');
      } else scheduleRetry();
    } catch {
      if (mounted.current && revision === generation.current) scheduleRetry();
    } finally {
      if (revision === generation.current) fallbackPending.current = false;
    }
  };

  return (
    <>
      {status !== 'loaded' && <IconNote className="h-1/3 w-1/3" />}
      {status !== 'error' && <img key={`${attempt}:${resolvedSource === src ? 'remote' : 'native'}`} src={resolvedSource} alt="" draggable={false} loading="lazy" decoding="async"
        onLoad={() => { clearTimeout(timer.current); setStatus('loaded'); }} onError={failed}
        className={`absolute inset-0 h-full w-full object-cover ${status === 'loaded' ? '' : 'opacity-0'}`} />}
      {status === 'error' && <span role="button" tabIndex={0} title="Повторить загрузку обложки" aria-label="Повторить загрузку обложки"
        onClick={retry} onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Enter' || event.key === ' ') retry(event); }}
        className="absolute bottom-0 right-0 cursor-pointer rounded-tl bg-black/60 px-1.5 py-0.5 text-xs text-white">↻</span>}
    </>
  );
}

export default memo(function Cover({ src, className = '' }) {
  return (
    <div className={`relative flex shrink-0 items-center justify-center overflow-hidden bg-white/10 text-white/35 ${className}`}>
      {src ? <CoverImage key={src} src={src} /> : <IconNote className="h-1/3 w-1/3" />}
    </div>
  );
});

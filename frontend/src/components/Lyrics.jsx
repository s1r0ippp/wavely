import { useEffect, useMemo, useRef, useState } from 'react';

/** Парсит LRC-строку в массив { time (сек), text } */
export function parseLrc(lrc) {
  const result = [];
  const timeRe = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  lrc.split(/\r?\n/).forEach((line) => {
    const stamps = [...line.matchAll(timeRe)];
    if (!stamps.length) return;
    const text = line.replace(timeRe, '').trim();
    stamps.forEach((m) => {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const frac = m[3] ? Number(m[3]) / Math.pow(10, m[3].length) : 0;
      result.push({ time: min * 60 + sec + frac, text });
    });
  });

  return result.sort((a, b) => a.time - b.time);
}

export default function Lyrics({ currentTime = 0, lrc, onSeek, emptyText = 'Текста нет' }) {
  const lines = useMemo(() => parseLrc(lrc || ''), [lrc]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef(null);
  const lineRefs = useRef([]);

  // Активная строка по currentTime
  useEffect(() => {
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].time <= currentTime) idx = i;
      else break;
    }
    setActiveIndex((prev) => (prev === idx ? prev : idx));
  }, [currentTime, lines]);

  // Плавный скролл: активная строка держится чуть выше центра
  useEffect(() => {
    const container = containerRef.current;
    const el = lineRefs.current[activeIndex];
    if (!container || !el) return;
    const target = el.offsetTop - container.clientHeight * 0.38 + el.clientHeight / 2;
    container.scrollTo({ top: target, behavior: 'smooth' });
  }, [activeIndex]);

  if (!lines.length) {
    return (
      <div className="flex h-full items-center px-2 text-2xl font-semibold leading-snug text-white/30">
        {emptyText}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="h-full overflow-y-auto px-2 py-[40vh] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {lines.map((line, i) => {
        const isActive = i === activeIndex;
        const dist = activeIndex < 0 ? 1 : Math.abs(i - activeIndex);
        return (
          <p
            key={`${line.time}-${i}`}
            ref={(el) => (lineRefs.current[i] = el)}
            onClick={() => onSeek?.(line.time)}
            style={{ filter: isActive ? 'none' : `blur(${Math.min(dist, 4) * 0.5}px)` }}
            className={`my-3 origin-left cursor-pointer text-[34px] font-bold leading-tight transition-all duration-500 ease-out hover:!blur-none
              ${isActive ? 'scale-100 text-white' : 'scale-[0.96] text-white/30 hover:text-white/60'}`}
          >
            {line.text || '...'}
          </p>
        );
      })}
    </div>
  );
}

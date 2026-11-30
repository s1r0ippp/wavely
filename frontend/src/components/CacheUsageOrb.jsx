const POINTS = Array.from({ length: 170 }, (_, index) => {
  const y = 1 - index / 169 * 2;
  const radius = Math.sqrt(1 - y * y);
  const angle = index * 2.399963229728653;
  const x = Math.cos(angle) * radius;
  const z = Math.sin(angle) * radius;
  return { x: 60 + x * 43, y: 60 + y * 43, z };
}).sort((a, b) => a.z - b.z);

export function usagePercent(bytes, limitBytes) {
  if (!Number.isFinite(bytes) || !Number.isFinite(limitBytes) || limitBytes <= 0) return null;
  return Math.min(100, Math.max(0, bytes / limitBytes * 100));
}

export default function CacheUsageOrb({ bytes, limitBytes }) {
  const percent = usagePercent(bytes, limitBytes);
  const label = percent === null ? '—' : `${Math.round(percent)}%`;
  return <div className="relative h-20 w-20 shrink-0" role="progressbar" aria-label="Заполнение аудиокэша"
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent === null ? undefined : Math.round(percent)}
    aria-valuetext={percent === null ? 'Сведения недоступны' : `${label} лимита кэша`}>
    <svg viewBox="0 0 120 120" className="h-full w-full overflow-visible" aria-hidden="true">
      <circle cx="60" cy="60" r="51" fill="var(--appearance-surface)" stroke="var(--appearance-border)" strokeWidth="1" />
      <g className="cache-orb-points">
        {POINTS.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r={.65 + (point.z + 1) * .35}
          fill="var(--appearance-accent)" opacity={.12 + (point.z + 1) * .2} />)}
      </g>
      <circle cx="60" cy="60" r="51" fill="none" stroke="var(--appearance-accent)" strokeWidth="2.5"
        strokeLinecap="round" pathLength="100" strokeDasharray={`${percent ?? 0} 100`} transform="rotate(-90 60 60)"
        className="motion-safe:transition-[stroke-dasharray] motion-safe:duration-500" />
      <circle cx="60" cy="60" r="26" fill="var(--appearance-surface)" fillOpacity=".95" />
    </svg>
    <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm font-semibold tabular-nums text-[var(--appearance-text)]">{label}</span>
  </div>;
}

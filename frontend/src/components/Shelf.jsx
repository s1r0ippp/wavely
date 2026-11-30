export default function Shelf({ title, children, className = '' }) {
  return (
    <section className={className}>
      <h2 className="mb-3 px-1 text-xl font-bold">{title}</h2>
      <div className="flex gap-4 overflow-x-auto px-1 pb-3">{children}</div>
    </section>
  );
}

export function ShelfSkeleton() {
  return (
    <div className="flex gap-4 overflow-hidden px-1 pb-3">
      {Array.from({ length: 7 }, (_, i) => (
        <div key={i} className="w-40 shrink-0 animate-pulse">
          <div className="aspect-square w-full rounded-xl bg-white/10" />
          <div className="mt-2 h-3 w-28 rounded bg-white/10" />
          <div className="mt-1.5 h-3 w-20 rounded bg-white/5" />
        </div>
      ))}
    </div>
  );
}

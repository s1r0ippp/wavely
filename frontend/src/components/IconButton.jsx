export default function IconButton({ active = false, label, className = '', children, ...rest }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors
        ${active ? 'bg-white/15 text-white' : 'text-white/55 hover:bg-white/10 hover:text-white'} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

import IconButton from './IconButton';

export default function ExcludeButton({ active, disabled, onClick }) {
  return (
    <IconButton active={active} disabled={disabled} onClick={onClick} aria-pressed={active}
      label={active ? 'Снять исключение трека и исполнителя' : 'Исключить трек и исполнителя из рекомендаций'}
      className="disabled:opacity-30">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5" aria-hidden="true">
        <circle cx="12" cy="12" r="8" /><path d="m6.4 6.4 11.2 11.2" />
      </svg>
    </IconButton>
  );
}

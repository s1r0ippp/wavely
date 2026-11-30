import SoundSettings from '../components/SoundSettings.jsx';

export default function NativeSoundSettings() {
  return (
    <div className="space-y-4">
      <aside role="note" className="glass rounded-2xl border [border-color:var(--appearance-border)] p-4 text-sm leading-relaxed">
        <p className="font-semibold">Нативный звук · Rust</p>
        <p className="mt-1 appearance-muted">
          Звук декодируется вне браузера. Скорость 0.5–2× меняется на Rust без изменения тона (WSOLA).
          Эквалайзер, ночной режим, плавные края и кроссфейд работают на Rust.
          Нормализация анализирует файл в фоне: целевой уровень −16 LUFS, усиление до +9 дБ с ограничением по пикам; первый анализ может занять время. Для ещё не скачанного потока LUFS-коррекция пока не применяется.
          Спектр рассчитывается Rust-движком без браузерного аудиографа.
        </p>
      </aside>
      <SoundSettings />
    </div>
  );
}

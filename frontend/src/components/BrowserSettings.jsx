import YoutubeNetworkSettings from './YoutubeNetworkSettings';
import { useEffect, useId, useState } from 'react';

const BROWSERS = [
  { id: 'none', label: 'Не использовать cookies браузера' },
  { id: 'firefox', label: 'Firefox' },
  { id: 'chrome', label: 'Chrome' },
  { id: 'edge', label: 'Edge' },
  { id: 'brave', label: 'Brave' },
  { id: 'yandex', label: 'Яндекс Браузер' },
  { id: 'helium', label: 'Helium' },
];

export default function BrowserSettings() {
  const id = useId();
  const [browsers, setBrowsers] = useState([]);
  const [browser, setBrowser] = useState('none');
  const [profile, setProfile] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState(null);
  const busy = loading || saving;
  const choices = BROWSERS.filter((item) => window.api?.runtime !== 'tauri' || !['yandex', 'helium'].includes(item.id)).map((item) => ({
    ...item,
    ...browsers.find((entry) => entry.id === item.id),
    ...(item.id === 'none' ? { label: item.label } : {}),
  }));

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const response = await window.api.getBrowserSettings();
        if (!alive) return;
        setBrowsers(response?.browsers || []);
        if (response?.settings) {
          setBrowser(response.settings.browser);
          setProfile(response.settings.profile);
        }
        if (!response?.ok) {
          setResult({ ok: false, text: response?.error || 'Не удалось загрузить настройки браузера.' });
        }
      } catch (error) {
        if (alive) setResult({ ok: false, text: error?.message || 'Не удалось загрузить настройки браузера.' });
      } finally {
        if (alive) setLoading(false);
      }
    };
    load();
    return () => { alive = false; };
  }, []);

  const chooseBrowser = (value) => {
    setBrowser(value);
    setProfile(value === 'none' ? '' : choices.find((item) => item.id === value)?.profile || '');
    setResult(null);
  };

  const save = async (event) => {
    event.preventDefault();
    if (busy) return;
    setResult(null);
    const directory = profile.trim();
    if (browser !== 'none' && (!directory || !/^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/i.test(directory) || /[\0\r\n]/.test(directory))) {
      setResult({ ok: false, text: 'Укажите абсолютный путь к существующей папке профиля браузера.' });
      return;
    }
    setSaving(true);
    try {
      const response = await window.api.saveBrowserSettings({
        browser,
        profile: browser === 'none' ? '' : directory,
      });
      if (response?.browsers) setBrowsers(response.browsers);
      if (!response?.ok) throw new Error(response?.error || 'Не удалось сохранить настройки браузера.');
      setBrowser(response.settings.browser);
      setProfile(response.settings.profile);
      setResult({ ok: true, text: 'Настройки сохранены. Они будут использованы при следующих сетевых запросах yt-dlp, если не заданы переопределения.' });
    } catch (error) {
      setResult({ ok: false, text: error?.message || 'Не удалось сохранить настройки браузера.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
    <section aria-labelledby={`${id}-title`} aria-busy={busy} className="glass rounded-2xl p-5 text-white">
      <h2 id={`${id}-title`} className="text-lg font-semibold">Cookies YouTube из браузера</h2>
      <p className="mt-1 text-sm leading-relaxed text-white/50">
        По умолчанию cookies браузера не используются. Обнаружение браузера само по себе не даёт разрешения на их чтение.
      </p>

      <form onSubmit={save} className="mt-4 space-y-4">
        <div>
          <label htmlFor={`${id}-browser`} className="mb-2 block text-sm font-medium">Браузер</label>
          <select
            id={`${id}-browser`}
            value={browser}
            disabled={busy}
            onChange={(event) => chooseBrowser(event.target.value)}
            className="w-full rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] px-3 py-2.5 text-sm outline-none focus:border-white/30 disabled:opacity-50"
          >
            {choices.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}{item.id !== 'none' ? ` — ${loading ? 'проверяем…' : item.detected ? 'обнаружен' : 'не обнаружен'}` : ''}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor={`${id}-profile`} className="mb-2 block text-sm font-medium">Папка профиля</label>
          <input
            id={`${id}-profile`}
            type="text"
            value={profile}
            disabled={busy || browser === 'none'}
            required={browser !== 'none'}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${id}-profile-help`}
            onChange={(event) => { setProfile(event.target.value); setResult(null); }}
            placeholder="Абсолютный путь к папке профиля"
            className="w-full rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-input)] px-3 py-2.5 text-sm outline-none placeholder:text-white/30 focus:border-white/30 disabled:opacity-50"
          />
          <p id={`${id}-profile-help`} className="mt-2 text-xs leading-relaxed text-white/50">
            Для выбранного браузера нужна существующая папка профиля с абсолютным путём.
            Обнаруженный путь подставляется при выборе, но его можно изменить вручную, даже если браузер не обнаружен.
            Существование и доступность папки проверяются при сохранении. Автосохранения нет.
          </p>
        </div>

        <div id={`${id}-consent`} className="rounded-xl border border-amber-400/20 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100/80">
          Выбирая браузер и нажимая «Сохранить», вы разрешаете yt-dlp читать cookies YouTube
          из вашего собственного профиля браузера и использовать их для сетевых запросов к YouTube.
          Используйте только свой профиль. Cookies дают доступ к аккаунту: не передавайте их другим
          и не публикуйте файлы cookies или содержимое профиля. Чтобы отключить этот источник cookies,
          выберите «Не использовать cookies браузера» и сохраните.
        </div>

        <div className="space-y-2 text-xs leading-relaxed text-white/50">
          <p>
            Переменная окружения <code>YTDLP_COOKIES_FILE</code> или явные cookie-аргументы
            в <code>YTDLP_EXTRA_ARGS</code> имеют приоритет над настройками этой карточки,
            в том числе над отключением cookies браузера.
          </p>
          <p>
            «Обнаружен» не означает, что cookies удастся расшифровать. Chrome, Helium и Яндекс Браузер
            могут ограничивать расшифровку из-за защиты и привязки шифрования к приложению или системе.
            Сохранение настроек не проверяет чтение cookies и доступ к YouTube.
          </p>
        </div>

        <button
          type="submit"
          disabled={busy}
          aria-describedby={`${id}-consent`}
          className="rounded-xl bg-white px-4 py-2.5 text-sm font-medium text-black transition hover:bg-white/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          {loading ? 'Загрузка…' : saving ? 'Сохранение…' : 'Сохранить'}
        </button>

        {result && (
          <p
            role={result.ok ? 'status' : 'alert'}
            className={`break-words rounded-xl border px-3 py-2 text-sm ${result.ok
              ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200'
              : 'border-red-400/25 bg-red-500/10 text-red-200'}`}
          >
            {result.text}
          </p>
        )}
      </form>
    </section>
    <YoutubeNetworkSettings />
    </>
  );
}

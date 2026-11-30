import { useEffect, useId, useState } from 'react';

export default function YoutubeNetworkSettings() {
  const id = useId();
  const [mode, setMode] = useState('direct');
  const [proxyUrl, setProxyUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    let alive = true;
    Promise.resolve().then(() => window.api.getYoutubeNetworkSettings()).then((response) => {
      if (!alive) return;
      if (response?.settings) {
        setMode(response.settings.mode || 'direct');
        setProxyUrl(response.settings.proxyUrl || '');
      }
      if (!response?.ok) setResult({ ok: false, text: response?.error || 'Не удалось загрузить настройки прокси.' });
    }).catch((error) => {
      if (alive) setResult({ ok: false, text: error?.message || 'Не удалось загрузить настройки прокси.' });
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const save = async (event) => {
    event.preventDefault();
    if (loading || saving) return;
    setSaving(true);
    setResult(null);
    try {
      const response = await window.api.saveYoutubeNetworkSettings({ mode, proxyUrl: mode === 'proxy' ? proxyUrl.trim() : '' });
      if (!response?.ok) throw new Error(response?.error || 'Не удалось сохранить настройки.');
      setMode(response.settings.mode);
      setProxyUrl(response.settings.proxyUrl);
      setResult({ ok: true, text: 'Сохранено. Настройка применяется к следующим запросам YouTube Music.' });
    } catch (error) {
      setResult({ ok: false, text: error?.message || 'Не удалось сохранить настройки.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby={`${id}-title`} aria-busy={loading || saving} className="glass rounded-2xl p-5 text-white">
      <h2 id={`${id}-title`} className="text-lg font-semibold">Сетевое подключение YouTube Music</h2>
      <p className="mt-1 text-sm leading-relaxed text-white/50">
        Прокси используется только для запросов каталога YouTube Music и получения аудиопотока. Остальные источники музыки и трафик Windows не перенаправляются.
      </p>
      <form onSubmit={save} className="mt-4 space-y-4">
        <div>
          <label htmlFor={`${id}-mode`} className="mb-2 block text-sm font-medium">Режим подключения</label>
          <select id={`${id}-mode`} value={mode} disabled={loading || saving}
            onChange={(event) => { setMode(event.target.value); setResult(null); }}
            className="w-full rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] px-3 py-2.5 text-sm outline-none focus:border-white/30 disabled:opacity-50">
            <option value="direct">Напрямую (по умолчанию)</option>
            <option value="proxy">Через прокси (HTTP, HTTPS, SOCKS5)</option>
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-url`} className="mb-2 block text-sm font-medium">Адрес прокси</label>
          <input id={`${id}-url`} type="text" value={proxyUrl} disabled={loading || saving || mode !== 'proxy'}
            onChange={(event) => { setProxyUrl(event.target.value); setResult(null); }}
            placeholder="socks5://user:pass@127.0.0.1:1080" autoComplete="off" spellCheck={false}
            className="w-full rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-input)] px-3 py-2.5 text-sm outline-none placeholder:text-white/30 focus:border-white/30 disabled:opacity-50" />
          <p className="mt-2 text-xs leading-relaxed text-white/50">
            Поддерживаются HTTP, HTTPS и SOCKS5. Для авторизации укажите логин и пароль прямо в адресе, например: <br/>
            <code>socks5://login:password@host:port</code><br/>
            <code>http://login:password@host:port</code><br/>
            Укажите адрес реально работающего прокси-сервера.
          </p>
        </div>
        <button type="submit" disabled={loading || saving}
          className="rounded-xl bg-white px-4 py-2.5 text-sm font-medium text-black transition hover:bg-white/90 disabled:cursor-not-allowed disabled:opacity-40">
          {loading ? 'Загрузка…' : saving ? 'Сохранение…' : 'Сохранить'}
        </button>
        {result && <p role={result.ok ? 'status' : 'alert'}
          className={`break-words rounded-xl border px-3 py-2 text-sm ${result.ok ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200' : 'border-red-400/25 bg-red-500/10 text-red-200'}`}>
          {result.text}
        </p>}
      </form>
    </section>
  );
}

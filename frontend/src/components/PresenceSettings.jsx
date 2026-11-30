import { useEffect, useId, useState } from 'react';
import ToggleSwitch from './ToggleSwitch';

const button = 'rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] px-4 py-2.5 text-sm font-medium hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-40';
const input = 'w-full rounded-xl border [border-color:var(--appearance-border)] bg-black/25 px-3 py-2 text-sm text-white placeholder:text-white/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white';

function Status({ message }) {
  if (!message) return null;
  const tone = message.ok ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-200' : 'border-rose-400/25 bg-rose-500/10 text-rose-200';
  return <p role="status" className={`rounded-xl border px-3 py-2 text-sm ${tone}`}>{message.text}</p>;
}

export default function PresenceSettings() {
  const id = useId();
  const api = window.api?.presence;
  const [saved, setSaved] = useState(null);
  const [discordId, setDiscordId] = useState('');
  const [discordOn, setDiscordOn] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [secret, setSecret] = useState('');
  const [lastfmOn, setLastfmOn] = useState(false);
  const [login, setLogin] = useState({ username: '', password: '' });
  const [discordMsg, setDiscordMsg] = useState(null);
  const [lastfmMsg, setLastfmMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  const apply = (settings) => {
    setSaved(settings);
    setDiscordId(settings.discord.clientId);
    setDiscordOn(settings.discord.enabled);
    setApiKey(settings.lastfm.apiKey);
    setLastfmOn(settings.lastfm.enabled);
  };
  useEffect(() => {
    let active = true;
    const refresh = () => api?.get().then((settings) => { if (active && settings) setSaved(settings); }).catch(() => {});
    api?.get().then((settings) => { if (active && settings) apply(settings); }).catch(() => {});
    const timer = window.api?.runtime === 'tauri' ? setInterval(refresh, 5000) : null;
    return () => { active = false; if (timer) clearInterval(timer); };
  }, []);

  if (!api) return <p className="text-sm appearance-muted">Эти настройки доступны только в приложении.</p>;

  const saveDiscord = async (enabled = discordOn) => {
    setBusy(true);
    let result;
    try { result = await api.save({ discord: { enabled, ...(window.api?.runtime === 'tauri' ? { clientId: '1572693488120627401' } : { clientId: discordId }) } }); }
    catch (error) { result = { ok: false, error: String(error?.message || error) }; }
    finally { setBusy(false); }
    if (result.ok) { apply(result.settings); setDiscordMsg({ ok: true, text: result.settings.discord.enabled ? 'Сохранено. Откройте Discord: статус появится при следующем треке.' : 'Сохранено. Статус в Discord выключен.' }); }
    else setDiscordMsg({ ok: false, text: result.error });
  };
  const saveKeys = async () => {
    const result = await api.save({ lastfm: { enabled: lastfmOn, apiKey, secret } });
    if (result.ok) { apply(result.settings); setSecret(''); setLastfmMsg({ ok: true, text: 'Ключи сохранены.' }); }
    else setLastfmMsg({ ok: false, text: result.error });
  };
  const doLogin = async () => {
    setBusy(true);
    try {
      const result = await api.lastfmLogin(login);
      setLogin({ username: '', password: '' });
      if (result.ok) { apply(result.settings); setLastfmMsg({ ok: true, text: `Вы вошли как ${result.settings.lastfm.username}. Пароль не сохраняется.` }); }
      else setLastfmMsg({ ok: false, text: result.error });
    } finally { setBusy(false); }
  };
  const doLogout = async () => { const result = await api.lastfmLogout(); if (result.ok) { apply(result.settings); setLastfmMsg({ ok: true, text: 'Вы вышли из Last.fm.' }); } };
  const toggleLastfm = async (value) => {
    setLastfmOn(value);
    const result = await api.save({ lastfm: { enabled: value, apiKey } });
    if (result.ok) apply(result.settings);
  };

  const connected = saved?.lastfm.connected;
  return (
    <div className="space-y-4">
      <header>
        <h2 className="text-xl font-bold">Сервисы</h2>
        <p className="mt-1 text-sm appearance-muted">Статус «Слушает» в Discord и скробблинг в Last.fm.</p>
      </header>

      <section aria-labelledby={`${id}-discord`} className="glass space-y-3 rounded-2xl p-5 text-white">
        <div className="flex items-center justify-between gap-3">
          <h3 id={`${id}-discord`} className="text-lg font-semibold">Discord Rich Presence</h3>
          <ToggleSwitch checked={discordOn} onChange={window.api?.runtime === 'tauri' ? saveDiscord : setDiscordOn} disabled={busy || !saved} label="Показывать трек в Discord" />
        </div>
        {window.api?.runtime === 'tauri' ? <p className="text-sm leading-relaxed appearance-muted">Показывать текущий трек через приложение Wavely. Просто включите переключатель; Discord Desktop должен быть запущен.</p> : <>
        <p className="text-sm leading-relaxed text-white/50">Создайте приложение на discord.com/developers (имя будет в статусе, например Wavely) и вставьте его Application ID. Discord должен быть запущен на этом же компьютере.</p>
        <input className={input} inputMode="numeric" placeholder="Application ID (17–20 цифр)" aria-label="Application ID Discord" value={discordId} onChange={(e) => setDiscordId(e.target.value)} />
        <div className="flex flex-wrap items-center gap-3"><button type="button" className={button} onClick={() => saveDiscord()}>Сохранить</button></div>
                </>}
        {saved?.discord.status && <p role="status" className="text-xs appearance-muted">Подключение: {({ disabled: 'выключено', connecting: 'подключаемся…', connected: 'IPC подключён, ждём подтверждение', active: 'Discord подтвердил активность трека', idle: 'подключён; воспроизведение на паузе или трек не выбран', error: 'нет подтверждённой активности' })[saved.discord.status] || saved.discord.status}{saved.discord.error ? ` · ${saved.discord.error}` : ''}</p>}
        {window.api?.runtime === 'tauri' && <p className="text-xs appearance-muted">При включении название, исполнитель и HTTPS-адрес обложки передаются Discord для показа в профиле. Изображение загружает Discord; локальные файлы и data-URL не передаются.</p>}
        <Status message={discordMsg} />
      </section>

      {saved?.capabilities?.lastfm === false ? <section className="glass rounded-2xl p-5"><h3 className="text-lg font-semibold">Last.fm</h3><p className="mt-2 text-sm appearance-muted">Скробблинг ещё переносится. Ключи и пароль в этой тестовой версии вводить не нужно.</p></section> : <section aria-labelledby={`${id}-lastfm`} className="glass space-y-3 rounded-2xl p-5 text-white">
        <div className="flex items-center justify-between gap-3">
          <h3 id={`${id}-lastfm`} className="text-lg font-semibold">Last.fm</h3>
          <ToggleSwitch checked={lastfmOn && !!connected} onChange={toggleLastfm} label="Скробблить в Last.fm" disabled={!connected} />
        </div>
        <p className="text-sm leading-relaxed text-white/50">Получите API-ключ и секрет на last.fm/api/account/create. Трек засчитывается после половины длины (но не дольше 4 минут), короткие треки до 30 секунд не учитываются. Секрет хранится зашифрованным средствами системы, если это возможно.</p>
        <div className="grid gap-3 md:grid-cols-2">
          <input className={input} placeholder="API-ключ (32 символа)" aria-label="API-ключ Last.fm" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          <input className={input} type="password" autoComplete="off" placeholder={saved?.lastfm.hasSecret ? 'Секрет сохранён (введите, чтобы заменить)' : 'Секрет (32 символа)'} aria-label="Секрет Last.fm" value={secret} onChange={(e) => setSecret(e.target.value)} />
        </div>
        <div className="flex flex-wrap items-center gap-3"><button type="button" className={button} onClick={saveKeys}>Сохранить ключи</button></div>
        {connected ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-emerald-200">Подключено: {saved.lastfm.username}</p>
            <button type="button" className={button} onClick={doLogout}>Выйти</button>
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto]">
            <input className={input} autoComplete="username" placeholder="Логин Last.fm" aria-label="Логин Last.fm" value={login.username} onChange={(e) => setLogin({ ...login, username: e.target.value })} />
            <input className={input} type="password" autoComplete="current-password" placeholder="Пароль" aria-label="Пароль Last.fm" value={login.password} onChange={(e) => setLogin({ ...login, password: e.target.value })} />
            <button type="button" className={button} disabled={busy || !saved?.lastfm.hasSecret || !saved?.lastfm.apiKey} onClick={doLogin}>{busy ? 'Входим…' : 'Войти'}</button>
          </div>
        )}
        <Status message={lastfmMsg} />
      </section>}
    </div>
  );
}

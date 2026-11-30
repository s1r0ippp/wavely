import { useEffect, useState } from 'react';

const LABELS = {
  disabled: 'Обновления недоступны', idle: 'Готово к проверке', checking: 'Проверяем обновления…',
  available: 'Доступна новая версия', 'not-available': 'Установлена последняя версия',
  downloading: 'Скачиваем обновление…', downloaded: 'Обновление готово к установке', error: 'Не удалось выполнить обновление',
};

export default function UpdateSettings() {
  const [state, setState] = useState(null);
  useEffect(() => {
    let alive = true;
    let received = false;
    const unsubscribe = window.api.updates.onState((next) => { received = true; if (alive) setState(next); });
    window.api.updates.status().then((res) => { if (alive && !received) setState(res.state); }).catch(() => {
      if (alive) setState({ status: 'error' });
    });
    return () => { alive = false; unsubscribe(); };
  }, []);
  const action = async (name) => {
    try { const res = await window.api.updates[name](); setState(res.state); }
    catch { setState((s) => ({ ...s, status: 'error' })); }
  };
  const status = state?.status;
  const button = 'rounded-xl bg-white px-4 py-2 text-sm font-medium text-black hover:bg-white/90 disabled:opacity-40';
  return (
    <section className="glass space-y-4 rounded-2xl p-5">
      <h2 className="text-lg font-semibold">Обновления Wavely</h2>
      <p className="text-sm text-white/60">Текущая версия: {state?.currentVersion || '…'}</p>
      <p role="status">{LABELS[status] || 'Загрузка…'}{state?.version ? ` · ${state.version}` : ''}</p>
      {status === 'disabled' && <p className="text-sm text-white/50">Проверка работает только в установленной Windows-версии с настроенным источником релизов. В режиме npm run dev обновления отключены.</p>}
      {status === 'error' && <p className="text-sm text-red-200">Проверьте подключение к интернету и доступность опубликованного релиза, затем повторите проверку.</p>}
      {status === 'downloading' && <div><progress className="w-full accent-white" value={state.percent || 0} max="100" /><p className="text-sm text-white/60">{Math.round(state.percent || 0)}%</p></div>}
      <div className="flex flex-wrap gap-3">
        <button className={button} disabled={!['idle', 'not-available', 'error'].includes(status)} onClick={() => action('check')}>Проверить обновления</button>
        {status === 'available' && <button className={button} onClick={() => action('download')}>Скачать обновление</button>}
        {status === 'downloaded' && <button className={button} onClick={() => action('install')}>Установить и перезапустить</button>}
      </div>
      <p className="text-xs leading-relaxed text-white/45">Проверка выполняется автоматически при запуске и каждые 4 часа. Загрузка начинается только по вашей команде. Установка завершит воспроизведение и перезапустит приложение. Библиотека и настройки остаются в пользовательской папке данных.</p>
    </section>
  );
}

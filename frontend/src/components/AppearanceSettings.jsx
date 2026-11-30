import { useEffect, useRef, useState } from 'react';
import ToggleSwitch from './ToggleSwitch';
import { IconMinimize, IconPlus } from './Icons';
import { clearBackground, readBackground, saveBackground, subscribeBackground } from '../lib/background-store';
import { applyAppearance, HOME_ITEMS, readAppearance, SIDEBAR_ITEMS, subscribeAppearance, THEMES } from '../lib/appearance';

const buttonClass = 'appearance-button';

export default function AppearanceSettings() {
  const [settings, setSettings] = useState(readAppearance);
  useEffect(() => subscribeAppearance(setSettings), []);
  const currentScale = Math.round(settings.interfaceScale * 100);
  const [scaleDraft, setScaleDraft] = useState(currentScale);
  useEffect(() => setScaleDraft(currentScale), [currentScale]);
  const isTauri = settings.interfaceScaleVersion === 2;
    const maxScale = isTauri ? 100 : 110;
    const scaleChoices = [...new Set([80, 85, 90, 95, 100, 105, 110, scaleDraft])].filter((value) => value <= maxScale).sort((a, b) => a - b);
  const [background, setBackground] = useState(null);
  const [backgroundLoading, setBackgroundLoading] = useState(true);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const fileInput = useRef(null);
  const busy = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let alive = true;
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      try {
        const blob = await readBackground();
        if (alive && current === revision) setBackground(blob);
      } catch (failure) {
        if (alive && current === revision) setError(failure.message);
      } finally {
        if (alive && current === revision) setBackgroundLoading(false);
      }
    };
    const unsubscribe = subscribeBackground(refresh);
    refresh();
    return () => { alive = false; mounted.current = false; unsubscribe(); };
  }, []);

  const changeBackground = async (file) => {
    if (busy.current) return;
    busy.current = true;
    setError('');
    setProgress(file ? 'Проверка изображения…' : 'Удаление фона…');
    try {
      const blob = file
        ? await saveBackground(file, (message) => { if (mounted.current) setProgress(message); })
        : await clearBackground();
      if (mounted.current) setBackground(blob || null);
    } catch (failure) {
      if (mounted.current) setError(failure.message || 'Не удалось изменить фон.');
    } finally {
      busy.current = false;
      if (mounted.current) setProgress('');
    }
  };

  const update = (change) => applyAppearance(change(readAppearance()));
  const move = (id, offset) => update((current) => {
    const order = [...current.sidebar.order];
    const index = order.indexOf(id);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= order.length) return current;
    [order[index], order[target]] = [order[target], order[index]];
    return { ...current, sidebar: { ...current.sidebar, order } };
  });
  const toggleSidebar = (id) => update((current) => ({
    ...current,
    sidebar: {
      ...current.sidebar,
      hidden: current.sidebar.hidden.includes(id)
        ? current.sidebar.hidden.filter((item) => item !== id)
        : [...current.sidebar.hidden, id],
    },
  }));

  return (
    <section className="glass appearance-page space-y-6 rounded-2xl p-5" aria-labelledby="appearance-heading">
      <h2 id="appearance-heading" className="text-xl font-bold">Внешний вид</h2>
      <fieldset>
        <legend className="mb-3 font-semibold">Тема</legend>
        <div className="flex flex-wrap gap-2">
          {THEMES.map(({ id, label }) => (
            <button key={id} type="button" className={buttonClass}
              aria-pressed={settings.theme === id} onClick={() => update((current) => ({ ...current, theme: id }))}>
              {label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-sm appearance-muted">Статичные темы не используют обложку трека как фон.</p>
      </fieldset>

      <fieldset>
        <legend className="mb-3 font-semibold">Масштаб интерфейса</legend>
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--appearance-inset)] p-3 text-sm">
          <span className="flex-1">Размер элементов и текста</span>
          <div role="group" aria-label="Выбор масштаба интерфейса" className="flex items-center gap-2">
            <button type="button" className={buttonClass} aria-label="Уменьшить масштаб интерфейса" disabled={scaleDraft <= 80}
              onClick={() => setScaleDraft((value) => Math.max(80, value - 5))}><IconMinimize className="h-4 w-4" /></button>
            <select aria-label="Масштаб интерфейса" aria-describedby="interface-scale-help"
              className="appearance-input rounded-xl px-3 py-2 tabular-nums" value={scaleDraft}
              onChange={(event) => setScaleDraft(Number(event.target.value))}>
              {scaleChoices.map((value) => <option key={value} value={value}>{value}%</option>)}
            </select>
            <button type="button" className={buttonClass} aria-label="Увеличить масштаб интерфейса" disabled={scaleDraft >= maxScale}
              onClick={() => setScaleDraft((value) => Math.min(maxScale, value + 5))}><IconPlus className="h-4 w-4" /></button>
          </div>
          <button type="button" className={buttonClass} disabled={scaleDraft === currentScale}
            onClick={() => update((current) => ({ ...current, interfaceScale: scaleDraft / 100 }))}>Применить</button>
          <button type="button" className={buttonClass} disabled={scaleDraft === 100} onClick={() => setScaleDraft(100)}>100%</button>
        </div>
        <p id="interface-scale-help" className="mt-2 text-sm appearance-muted">{isTauri ? '100% — стандартный компактный размер интерфейса. Выберите масштаб от 80 до 100%' : 'Выберите масштаб от 80 до 110%'} или используйте кнопки с шагом 5%, затем нажмите «Применить». До этого размер интерфейса не меняется. Настройка сохраняется, размер OSD остаётся прежним.</p>
      </fieldset>

      <fieldset aria-busy={backgroundLoading || !!progress} aria-describedby="background-help">
        <legend className="mb-3 font-semibold">Свой фон</legend>
        <p id="background-help" className="mb-3 text-sm appearance-muted">
          PNG, JPEG или GIF до 10 МБ. Изображение сохраняется на устройстве и используется во всех темах.
        </p>
        <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif" className="hidden"
          aria-label="Выберите изображение фона" disabled={backgroundLoading || !!progress}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) changeBackground(file);
          }} />
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={backgroundLoading || !!progress}
            onClick={() => fileInput.current?.click()}>Загрузить изображение</button>
          <button type="button" className={buttonClass} disabled={!background || backgroundLoading || !!progress}
            onClick={() => changeBackground(null)}>Убрать фон</button>
        </div>
        <p role="status" className="mt-2 text-sm appearance-muted">
          {progress || (backgroundLoading ? 'Загрузка фона…' : background ? 'Свой фон сохранён.' : 'Используется фон темы.')}
        </p>
        {progress && <progress className="appearance-upload-progress mt-2" aria-label={progress} />}
        {error && <p role="alert" className="mt-2 text-sm appearance-error">{error}</p>}
        <p className="mt-2 text-sm appearance-muted">
          Анимацию GIF нельзя приостановить, даже при включённом уменьшении движения. Для неподвижного фона выберите PNG или JPEG.
        </p>
      </fieldset>

      <div>
        <h3 className="mb-2 font-semibold">Боковая панель</h3>
        <p className="mb-3 text-sm appearance-muted">Измените порядок или скройте кнопки. Настройки всегда доступны.</p>
        <ul className="space-y-2">
          {settings.sidebar.order.map((id, index) => {
            const label = SIDEBAR_ITEMS.find((item) => item.id === id).label;
            const visible = !settings.sidebar.hidden.includes(id);
            return (
              <li key={id} className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--appearance-inset)] p-2">
                <span className="min-w-32 flex-1 text-sm">{label}</span>
                <button type="button" className={buttonClass} disabled={index === 0} aria-label={`${label}: переместить вверх`} onClick={() => move(id, -1)}>↑</button>
                <button type="button" className={buttonClass} disabled={index === settings.sidebar.order.length - 1} aria-label={`${label}: переместить вниз`} onClick={() => move(id, 1)}>↓</button>
                <ToggleSwitch label={`${label}: видимость`} checked={visible} onChange={() => toggleSidebar(id)} />
              </li>
            );
          })}
        </ul>
      </div>

      <fieldset>
        <legend className="mb-3 font-semibold">Разделы главной</legend>
        <div className="space-y-2">
          {HOME_ITEMS.map(({ id, label }) => (
            <div key={id} className="flex items-center justify-between gap-3 rounded-xl bg-[var(--appearance-inset)] p-3 text-sm">
              <span>{label}</span>
              <ToggleSwitch label={label} checked={settings.layout[id]} onChange={(checked) => {
                update((current) => ({ ...current, layout: { ...current.layout, [id]: checked } }));
              }} />
            </div>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-3 font-semibold">Эффекты окружения</legend>
        <div className="flex flex-wrap gap-2">
          {Object.entries({ off: 'Выкл', snow: 'Снег', rain: 'Дождь', bubbles: 'Мыльные пузыри', 'gold-dust': 'Золотая пыль', 'light-rain': 'Световой дождь', fireflies: 'Светлячки', sakura: 'Лепестки сакуры', leaves: 'Листопад', sparks: 'Искры' }).map(([id, label]) => (
            <button key={id} type="button" className={buttonClass} aria-pressed={settings.environment === id}
              onClick={() => update((current) => ({ ...current, environment: id }))}>{label}</button>
          ))}
        </div>
        <label className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-[var(--appearance-inset)] p-3 text-sm">
          <span className="flex-1">Интенсивность эффектов</span>
          <input type="range" min="25" max="200" step="5" value={Math.round(settings.environmentIntensity * 100)}
            disabled={settings.environment === 'off'} aria-label="Интенсивность эффектов окружения"
            className="volume-range h-5 w-40 shrink-0 cursor-pointer appearance-none disabled:opacity-40"
            style={{ '--p': `${(settings.environmentIntensity * 100 - 25) / 175 * 100}%` }}
            onChange={(event) => { const value = Number(event.target.value) / 100; update((current) => ({ ...current, environmentIntensity: value })); }} />
          <output className="w-12 text-right tabular-nums appearance-muted">{Math.round(settings.environmentIntensity * 100)}%</output>
        </label>
        <p className="mt-2 text-sm appearance-muted">Объёмные частицы движутся в трёх слоях и не перехватывают клики. Лепестки и листья мягко оседают на карточках, светлячки ненадолго садятся на края, искры оставляют короткие вспышки. Пузыри переливаются и медленно поднимаются, золотая пыль мягко мерцает, а световой дождь оставляет бирюзово-сиреневые штрихи. В полноэкранном плеере декор на панелях отключён.</p>
      </fieldset>
      <fieldset>
        <legend className="mb-3 font-semibold">Проигрыватель</legend>
        <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--appearance-inset)] p-3 text-sm">
          <span>Визуализатор</span>
          <ToggleSwitch label="Визуализатор проигрывателя" checked={settings.layout.visualizer} onChange={(checked) => {
            update((current) => ({ ...current, layout: { ...current.layout, visualizer: checked } }));
          }} />
        </div>
      </fieldset>
      <button type="button" className={buttonClass} onClick={() => applyAppearance({})}>Сбросить внешний вид</button>
    </section>
  );
}

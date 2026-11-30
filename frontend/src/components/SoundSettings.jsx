import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import ToggleSwitch from './ToggleSwitch';
import EqCurve from './EqCurve';
import { EQ_PRESETS, FADE_OPTIONS, effectiveEq, readFx, saveFx, subscribeFx } from '../lib/audio-fx';
import { forgetLoudness, formatGain, loudnessCount, subscribeLoudness } from '../lib/loudness';
import { readLoudnessStatus, subscribeLoudnessStatus } from '../lib/loudness-status';
import { genreName } from '../lib/genre-eq';

const button = 'rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] px-4 py-2.5 text-sm font-medium hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-40';
export default function SoundSettings() {
  const id = useId();
  const [fx, setFx] = useState(readFx);
  useEffect(() => subscribeFx(setFx), []);
  const [measured, setMeasured] = useState(loudnessCount);
  useEffect(() => subscribeLoudness(setMeasured), []);
  const loudness = useSyncExternalStore(subscribeLoudnessStatus, readLoudnessStatus);
  const eq = effectiveEq(fx);
  const update = (patch) => { saveFx({ ...fx, ...patch }); setFx(readFx()); };
  const setGain = (index, value) => {
    if (eq.gains[index] === value) return;
    // Правка вручную отключает динамический режим: берём текущую кривую как основу.
    const gains = eq.gains.map((g, i) => (i === index ? value : g));
    update({ gains, preset: 'custom', eqEnabled: true, dynamic: false });
  };

  return (
    <div className="space-y-4">
      <header>
        <h2 className="text-xl font-bold">Звук</h2>
        <p className="mt-1 text-sm appearance-muted">Эквалайзер, динамический режим по жанру, кроссфейд, плавные переходы и выравнивание громкости. Таймер сна — кнопка с луной в нижней панели.</p>
      </header>

      <section aria-labelledby={`${id}-dyn`} className="glass space-y-3 rounded-2xl p-5 text-white">
        <div className="flex items-center justify-between gap-3">
          <h3 id={`${id}-dyn`} className="text-lg font-semibold">Динамический эквалайзер</h3>
          <ToggleSwitch checked={fx.dynamic} onChange={(value) => update({ dynamic: value })} label="Динамический эквалайзер по жанру" />
        </div>
        <p className="text-sm leading-relaxed text-white/50">Подбирает кривую под жанр трека: жанр определяется по названию, исполнителю и странице жанра, с которой запущен трек. Поверх этого плеер слушает баланс частот трека и плавно (до ±4,5 дБ) сглаживает перекосы, так что режим работает и без слов-жанров в названии.</p>
        {fx.dynamic && (
          <p role="status" className="rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm text-white/80">
            {fx.autoGenre ? `Жанр: ${genreName(fx.autoGenre)}` : 'Жанр по названию не найден'}{fx.autoAdjust ? ', подстройка по спектру активна' : ', идёт анализ звука…'}
          </p>
        )}
      </section>

      <section aria-labelledby={`${id}-eq`} className="glass space-y-4 rounded-2xl p-5 text-white">
        <div className="flex items-center justify-between gap-3">
          <h3 id={`${id}-eq`} className="text-lg font-semibold">Эквалайзер</h3>
          <ToggleSwitch checked={fx.eqEnabled} onChange={(value) => update({ eqEnabled: value })} label="Включить эквалайзер" />
        </div>
        <div className="flex flex-wrap gap-2">
          {Object.entries(EQ_PRESETS).map(([key, preset]) => (
            <button key={key} type="button" aria-pressed={fx.preset === key}
              className={`${button} ${fx.preset === key ? 'brightness-150' : ''}`}
              onClick={() => update({ preset: key, gains: preset.gains.slice(), eqEnabled: true, dynamic: false })}>{preset.label}</button>
          ))}
        </div>
        <div className={eq.active ? '' : 'opacity-60'}>
          <EqCurve gains={eq.gains} enabled={eq.active} onChange={setGain} />
        </div>
      </section>

      <section aria-labelledby={`${id}-cross`} className="glass space-y-3 rounded-2xl p-5 text-white">
        <h3 id={`${id}-cross`} className="text-lg font-semibold">Кроссфейд</h3>
        <p className="text-sm leading-relaxed text-white/50">Два трека действительно накладываются друг на друга: следующий начинает нарастать, пока предыдущий затихает. Переход запускается за выбранное число секунд до конца трека — иначе перекрывать было бы уже нечего. Ручной пропуск и включённый повтор одного трека идут без наложения.</p>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Длительность кроссфейда">
          {FADE_OPTIONS.map((seconds) => (
            <button key={seconds} type="button" aria-pressed={fx.crossfade === seconds}
              className={`${button} ${fx.crossfade === seconds ? 'brightness-150' : ''}`}
              onClick={() => update({ crossfade: seconds })}>{seconds === 0 ? 'Выключен' : `${seconds} с`}</button>
          ))}
        </div>
      </section>

      <section aria-labelledby={`${id}-fade`} className="glass space-y-3 rounded-2xl p-5 text-white">
        <h3 id={`${id}-fade`} className="text-lg font-semibold">Плавные переходы</h3>
        <p className="text-sm leading-relaxed text-white/50">Мягкий вход и выход внутри самого трека: конец затихает, начало нарастает. Это не наложение двух треков — для него есть кроссфейд выше.</p>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Длительность перехода">
          {FADE_OPTIONS.map((seconds) => (
            <button key={seconds} type="button" aria-pressed={fx.fade === seconds}
              className={`${button} ${fx.fade === seconds ? 'brightness-150' : ''}`}
              onClick={() => update({ fade: seconds })}>{seconds === 0 ? 'Выключены' : `${seconds} с`}</button>
          ))}
        </div>
      </section>

      <section aria-labelledby={`${id}-norm`} className="glass space-y-3 rounded-2xl p-5 text-white">
        <div className="flex items-center justify-between gap-3">
          <h3 id={`${id}-norm`} className="text-lg font-semibold">Выравнивание громкости</h3>
          <ToggleSwitch checked={fx.normalize} onChange={(value) => update({ normalize: value })} label="Выравнивание громкости" />
        </div>
        <p className="text-sm leading-relaxed text-white/50">Выравнивает песни по воспринимаемой громкости (оценка LUFS, цель −18), сохраняя разницу между тихими и громкими моментами. Анализ исключает тишину и уточняется по ходу воспроизведения; первая поправка появляется после 15 секунд. Пиковый запас 2 дБ ограничивает усиление. Готовый замер применяется с начала песни, предварительный — уточняется.</p>
        {fx.normalize && (
          <div role="status" className="rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm text-white/80">
            {!loudness ? 'Ожидание трека для анализа.' : loudness.phase === 'error' ? (
              <>Анализ громкости не работает: {loudness.error}. Выключите и включите выравнивание для повторной попытки.</>
            ) : (
              <>
                {loudness.phase === 'measuring' ? `Анализ: ${Math.floor(loudness.seconds)} с, первая поправка после 15 с.` : 'Выравнивание активно.'}
                {Number.isFinite(loudness.lufs) && ` Уровень: ${loudness.lufs.toFixed(1)} LUFS.`}
                {` Поправка: ${formatGain(loudness.appliedDb)}.`}
                {Number.isFinite(loudness.desiredDb) && Math.abs(loudness.desiredDb - loudness.appliedDb) > 0.2 && ` Плавный переход к ${formatGain(loudness.desiredDb)}.`}
                {loudness.phase === 'applied' && Math.abs(loudness.appliedDb) < 0.2 && ' Поправка близка к нулю: исходный уровень уже подходит или усиление ограничено пиками.'}
              </>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <span className="text-white/50">
            {measured > 0 ? `Измерено треков: ${measured}` : 'Пока ни один трек не измерен'}
          </span>
          <button type="button" className={button} disabled={measured === 0}
            onClick={() => { forgetLoudness(); setMeasured(0); }}>Сбросить замеры</button>
        </div>
        {fx.normalize && measured > 0 && (
          <p className="text-sm text-white/50">Поправки лежат в своём кэше и не трогают файлы; отключение выравнивания сразу возвращает исходную громкость.</p>
        )}
      </section>

      <section aria-labelledby={`${id}-night`} className="glass space-y-3 rounded-2xl p-5 text-white">
        <div className="flex items-center justify-between gap-3">
          <h3 id={`${id}-night`} className="text-lg font-semibold">Ночной режим</h3>
          <ToggleSwitch checked={fx.nightMode} onChange={(value) => update({ nightMode: value })} label="Ночной режим" />
        </div>
        <p className="text-sm leading-relaxed text-white/50">Приглушает громкие моменты, не добавляя постоянного усиления. Тихие фрагменты остаются на исходном уровне, поэтому разница между ними и громкими уменьшается. Подходит для прослушивания на небольшой громкости. Для сохранения исходной динамики оставьте выключенным; выравнивание громкости работает независимо.</p>
      </section>
    </div>
  );
}

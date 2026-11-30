import { useState } from 'react';
import Cover from './Cover';
import { forgottenFavorites, summarizeStats } from '../lib/listening-stats';


const listeningTime = (seconds) => `${Math.floor(seconds / 3600)} ч ${Math.floor(seconds % 3600 / 60)} мин ${Math.floor(seconds % 60)} с`;

export default function StatsPage({ stats, likedTracks = [], onPlay }) {
  const [period, setPeriod] = useState('week');
  const summary = summarizeStats(stats, period);
  const forgotten = forgottenFavorites(likedTracks, stats);

  return (
    <section className="flex flex-col gap-6 pb-4">
      <header className="flex flex-wrap items-center justify-between gap-4 px-1">
        <div>
          <h1 className="text-3xl font-bold">Статистика</h1>
          <p className="mt-2 text-sm text-white/45">Фактическое время прослушивания за последние {summary.days} дней, включая сегодня (UTC).</p>
        </div>
        <div className="glass flex gap-1 rounded-xl p-1" role="group" aria-label="Период статистики">
          {[['week', 'Неделя'], ['month', 'Месяц']].map(([value, label]) => (
            <button key={value} type="button" aria-pressed={period === value} onClick={() => setPeriod(value)}
              className={`rounded-lg px-4 py-2 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-current ${period === value ? 'bg-white/15' : 'text-white/45 hover:bg-white/5'}`}>{label}</button>
          ))}
        </div>
      </header>
      <dl className="grid gap-4 sm:grid-cols-3">
        {[
          ['Время прослушивания', listeningTime(summary.seconds)],
          ['Прослушивания от 20 секунд', summary.count],
          ['Уникальные треки', summary.uniqueTracks],
        ].map(([label, value]) => (
          <div key={label} className="glass rounded-2xl p-5">
            <dt className="text-sm text-white/45">{label}</dt>
            <dd className="mt-3 text-2xl font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <section className="glass rounded-2xl p-5">
        <h2 className="text-lg font-semibold">Топ-5 на повторе</h2>
        <p className="mt-1 text-xs text-white/45">Треки с двумя и более прослушиваниями за выбранный период.</p>
        {summary.topTracks.length ? (
          <ol className="mt-4 flex flex-col gap-3">
            {summary.topTracks.map(({ key, track, count, seconds }, index) => (
              <li key={key} className="flex items-center gap-3">
                <span className="w-4 text-sm text-white/40">{index + 1}</span>
                <Cover src={track.cover} className="h-11 w-11 rounded-lg" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{track.title || 'Без названия'}</p>
                  <p className="truncate text-xs text-white/45">{track.artist}</p>
                </div>
                <div className="text-right text-xs tabular-nums">
                  <p>{count}×</p>
                  <p className="mt-1 text-white/45">{listeningTime(seconds)}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : <p className="mt-5 text-sm text-white/45">Пока нет повторных прослушиваний за этот период.</p>}
      </section>

      <section className="glass rounded-2xl p-5">
        <h2 className="text-lg font-semibold">Забытые любимые</h2>
        <p className="mt-1 text-xs text-white/45">В избранном, но не звучали ни разу за последние 90 дней и дольше.</p>
        {forgotten.length ? (
          <ol className="mt-4 flex flex-col gap-2">
            {forgotten.map((track) => (
              <li key={`${track.source || 'unknown'}:${track.id}`} className="flex items-center gap-3">
                <button type="button" disabled={!onPlay} onClick={() => onPlay?.(track)}
                  title={onPlay ? 'Слушать' : undefined}
                  className="flex min-w-0 flex-1 items-center gap-3 rounded-lg p-1 text-left transition-colors hover:bg-white/10 disabled:cursor-default disabled:hover:bg-transparent">
                  <Cover src={track.cover} className="h-11 w-11 rounded-lg" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{track.title || 'Без названия'}</span>
                    <span className="block truncate text-xs text-white/45">{track.artist}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        ) : <p className="mt-5 text-sm text-white/45">Все любимые треки звучали за последние 90 дней.</p>}
      </section>

      <p className="px-1 text-xs leading-relaxed text-white/35">Хранятся последние 90 дней. Время и число прослушиваний учитываются полностью; списки и уникальные треки ограничены метаданными 500 треков в день. История до включения статистики не восстанавливается.</p>
    </section>
  );
}

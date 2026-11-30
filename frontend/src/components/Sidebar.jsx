import { useEffect, useState } from 'react';
import { readAppearance, subscribeAppearance } from '../lib/appearance';
import { IconHeart, IconLink, IconHome, IconLibrary, IconLogo, IconLyrics, IconRefresh, IconSearch, IconSettings, IconStats } from './Icons';

const items = [
  { id: 'home', label: 'Главная', Icon: IconHome },
  { id: 'search', label: 'Поиск', Icon: IconSearch },
  { id: 'library', label: 'Библиотека', Icon: IconLibrary },
  { id: 'following', label: 'Мои исполнители', Icon: IconHeart },
  { id: 'stats', label: 'Профиль и статистика', Icon: IconStats },
  { id: 'foryou', label: 'Моя волна', Icon: IconHeart },

  { id: 'history', label: 'История', Icon: IconRefresh },
  { id: 'queue', label: 'Очередь', Icon: IconLyrics },
];

const cls = (active) =>
  `flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${
    active ? 'bg-white/15 text-white' : 'text-white/50 hover:bg-white/10 hover:text-white'
  }`;

export default function Sidebar({ page, onNavigate }) {
  const [appearance, setAppearance] = useState(readAppearance);
  useEffect(() => subscribeAppearance(setAppearance), []);
  const visibleItems = appearance.sidebar.order
    .filter((id) => id !== 'import' && !appearance.sidebar.hidden.includes(id))
    .map((id) => items.find((item) => item.id === id)).filter(Boolean);

  return (
    <aside className="liquid-glass-panel relative z-10 flex w-14 shrink-0 flex-col items-center gap-2 rounded-2xl py-4">
      <IconLogo className="mb-4 h-7 w-7 text-white" />
      {visibleItems.map(({ id, label, Icon }) => (
        <button key={id} title={label} aria-label={label} className={cls(page === id)} onClick={() => onNavigate(id)}>
          <Icon className="h-5 w-5" />
        </button>
      ))}
      <button
        title="Настройки"
        aria-label="Настройки"
        className={`${cls(page === 'settings')} mt-auto`}
        onClick={() => onNavigate('settings')}
      >
        <IconSettings className="h-5 w-5" />
      </button>
    </aside>
  );
}

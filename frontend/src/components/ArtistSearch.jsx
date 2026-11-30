import { useEffect, useId, useState } from 'react';
import Cover from './Cover';

export default function ArtistSearch({ value, onChange, onSubmit, inputRef, localArtists = [] }) {
  const [focused, setFocused] = useState(false);
  const [remote, setRemote] = useState([]);
  const [active, setActive] = useState(-1);
  const listId = useId();
  const query = value.trim();
  const canSuggest = query.length >= 2 && query.length <= 100 && !/^https?:\/\//i.test(query);

  useEffect(() => {
    setRemote([]);
    setActive(-1);
    if (!focused || !canSuggest) return;
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const res = await window.api.suggestArtists(query);
        if (alive && res?.ok) setRemote(res.artists);
      } catch {
        // Подсказки из библиотеки доступны даже без сети.
      }
    }, 350);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, focused, canSuggest]);

  const suggestions = new Map();
  if (canSuggest) {
    for (const item of localArtists) {
      const artist = typeof item === 'string' ? { name: item } : item;
      const name = artist.name.trim();
      const key = name.toLocaleLowerCase();
      if (!key || !key.includes(query.toLocaleLowerCase())) continue;
      const existing = suggestions.get(key);
      suggestions.set(key, { name: existing?.name || name, cover: existing?.cover || artist.cover });
    }
    for (const artist of remote) {
      const name = artist.name.trim();
      const key = name.toLocaleLowerCase();
      if (!key) continue;
      const existing = suggestions.get(key);
      suggestions.set(key, { name: existing?.name || name, cover: artist.cover || existing?.cover });
    }
  }
  const artists = [...suggestions.values()].slice(0, 8);
  const open = focused && artists.length > 0;
  const choose = (name) => {
    setFocused(false);
    onChange(name);
    onSubmit(name);
  };

  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={inputRef}
        value={value}
        role="combobox"
        aria-label="Поиск музыки или импорт по ссылке"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(e) => { onChange(e.target.value); setActive(-1); setFocused(true); }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            setActive((i) => e.key === 'ArrowDown' ? (i + 1) % artists.length : (i <= 0 ? artists.length - 1 : i - 1));
          } else if (e.key === 'Escape') {
            setFocused(false);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (open && active >= 0) choose(artists[active].name);
            else { setFocused(false); onSubmit(value); }
          }
        }}
        placeholder="Введите название песни или автора"
        className="w-full bg-transparent text-sm outline-none placeholder:text-white/30"
      />
      {open && (
        <div className="absolute inset-x-0 top-full z-30 mt-4 overflow-hidden rounded-xl border [border-color:var(--appearance-border)] bg-[var(--appearance-panel)] shadow-2xl">
          <p className="px-4 pb-1 pt-3 text-xs text-white/40">Исполнители</p>
          <ul id={listId} role="listbox" aria-label="Подсказки исполнителей" className="p-1">
            {artists.map(({ name, cover }, i) => (
              <li key={name.toLocaleLowerCase()} id={`${listId}-${i}`} role="option" aria-selected={i === active}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(name)}
                title={name}
                className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm ${i === active ? 'bg-white/10 text-white' : 'text-white/75'}`}
              >
                <span title="Обложка трека">
                  <Cover src={cover} className="h-8 w-8 shrink-0 rounded-md" />
                </span>
                <span className="min-w-0 truncate">{name}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

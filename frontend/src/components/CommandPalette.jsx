import { useEffect, useMemo, useRef, useState } from 'react';
import { buildSections, rankEntries } from '../lib/command-palette';
import { IconArrowLeft, IconChevronDown, IconSearch } from './Icons';

/**
 * Палитра команд (Ctrl+K). Список записей собирает App, ранжирование живёт
 * в lib/command-palette.js — здесь ввод, группировка, подменю и выбор.
 *
 * Запись с `submenu` — строка-контейнер: она не выполняется, а раскрывает записи
 * с `parent === submenu`. В обычном списке такие записи скрыты, в поиске —
 * контейнеры отбрасываются, а конкретные варианты находятся напрямую.
 */
export default function CommandPalette({ entries, onRun, onSearch, onClose }) {
  const dialogRef = useRef(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [submenu, setSubmenu] = useState(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    // focus() после showModal: у закрытого <dialog> display:none, и autoFocus не срабатывает
    inputRef.current?.focus();
    return () => dialog.close();
  }, []);

  const trimmed = query.trim();
  const opened = submenu ? entries.find((entry) => entry.id === submenu) : null;

  const { rows, items } = useMemo(() => {
    let base;
    if (submenu) base = entries.filter((entry) => entry.parent === submenu);
    // В поиске строка-контейнер отбрасывается, а варианты подменю находятся напрямую.
    // В обычном списке наоборот: видна строка-контейнер, её содержимое скрыто.
    else if (trimmed) base = entries.filter((entry) => !entry.submenu);
    else base = entries.filter((entry) => !entry.parent);

    let sections;
    if (trimmed) {
      const hits = rankEntries(base, query);
      if (submenu) sections = [{ label: opened?.title, items: hits }];
      else {
        const withSearch = onSearch
          ? [...hits, {
            id: 'palette-search', title: `Искать «${trimmed}»`, hint: 'YouTube Music', group: 'Поиск',
            run: () => onSearch(trimmed),
          }]
          // поиск по введённому тексту — последней строкой, чтобы не отбирать выбор у лучшего совпадения
          : hits;
        sections = [{ label: null, items: withSearch }];
      }
    } else if (submenu) {
      // «Назад» живёт первой строкой: уход из подменю не должен закрывать палитру,
      // поэтому это не запись с run, а отдельная ветка в runEntry.
      const back = { id: 'palette-back', title: 'Назад', group: opened?.title || 'Палитра', keywords: [], icon: IconArrowLeft };
      sections = [{ label: opened?.title, items: [back, ...base] }];
    } else {
      sections = buildSections(entries);
    }

    const listed = sections.flatMap((section) => section.items);

    const built = [];
    let index = 0;
    for (const section of sections) {
      if (section.label) built.push({ kind: 'label', label: section.label, key: `label:${section.label}` });
      for (const entry of section.items) built.push({ kind: 'option', entry, index: index++, key: entry.id });
    }
    return { rows: built, items: listed };
  }, [entries, query, trimmed, submenu, opened, onSearch]);

  const index = items.length ? Math.min(active, items.length - 1) : -1;
  const empty = !items.length;

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [index, items.length]);

  const runEntry = (entry) => {
    if (!entry) return;
    if (entry.id === 'palette-back') {
      setSubmenu(null);
      setQuery('');
      setActive(0);
      return;
    }
    if (entry.submenu) {
      setSubmenu(entry.submenu);
      setQuery('');
      setActive(0);
      return;
    }
    onRun(entry);
  };

  const leaveSubmenu = () => {
    setSubmenu(null);
    setQuery('');
    setActive(0);
  };

  const onKeyDown = (event) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActive((value) => {
        const current = Math.min(value, Math.max(0, items.length - 1));
        return Math.max(0, Math.min(items.length - 1, current + delta));
      });
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      runEntry(items[index]);
      return;
    }
    // Backspace на пустом вводе — вернуться из подменю, как в файловых менеджерах
    if (event.key === 'Backspace' && submenu && !query) {
      event.preventDefault();
      leaveSubmenu();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label="Палитра команд"
      onCancel={(event) => {
        event.preventDefault();
        if (submenu) leaveSubmenu();
        else onClose();
      }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      className="palette-dialog fixed inset-x-0 bottom-auto top-[9vh] m-0 mx-auto w-[min(620px,92vw)] overflow-hidden rounded-2xl"
    >
      <div className="palette-header flex items-center gap-2.5 px-4">
        <IconSearch className="h-4 w-4 shrink-0 palette-icon-muted" />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActive(0); }}
          onKeyDown={onKeyDown}
          placeholder={opened ? `Фильтр: ${opened.title.toLowerCase()}…` : 'Команда, трек, исполнитель, плейлист…'}
          aria-controls="palette-list"
          aria-activedescendant={index >= 0 ? `palette-option-${index}` : undefined}
          className="palette-input w-full select-text bg-transparent py-3.5 text-sm outline-none"
        />
        <kbd className="palette-esc shrink-0">Esc</kbd>
      </div>

      <ul ref={listRef} id="palette-list" role="listbox" aria-label="Команды" className="max-h-[52vh] overflow-y-auto px-1.5 py-1.5">
        {empty && !trimmed && <li className="px-3 py-6 text-center text-sm palette-icon-muted">Ничего не найдено</li>}
        {empty && trimmed && <li className="px-3 py-6 text-center text-sm palette-icon-muted">Среди команд и треков совпадений нет</li>}
        {rows.map((row) => {
          if (row.kind === 'label') {
            return <li key={row.key} role="presentation" className="palette-section-title">{row.label}</li>;
          }
          const { entry, index: i } = row;
          const selected = i === index;
          return (
            <li
              key={row.key}
              id={`palette-option-${i}`}
              role="option"
              aria-selected={selected}
              data-index={i}
              onMouseMove={() => { if (!selected) setActive(i); }}
              onClick={() => runEntry(entry)}
              className="palette-row"
            >
              {entry.icon
                ? <entry.icon className="palette-icon h-4 w-4 shrink-0" />
                : <span className="palette-icon h-4 w-4 shrink-0" />}
              <span className="min-w-0 flex-1 truncate">{entry.title}</span>
              {entry.badge && (
                <span className="palette-badge" data-active={entry.badge.active ? 'true' : 'false'}>{entry.badge.text}</span>
              )}
              {!entry.badge && entry.hint && (
                <span className="palette-hint shrink-0 truncate">{entry.hint}</span>
              )}
              {entry.submenu && <IconChevronDown className="palette-icon-muted h-3.5 w-3.5 shrink-0 -rotate-90" />}
            </li>
          );
        })}
      </ul>

      <p className="palette-footer flex flex-wrap items-center gap-x-2.5 gap-y-1 px-4 py-2 text-xs">
        <span className="flex items-center gap-1"><kbd className="palette-kbd">↑</kbd><kbd className="palette-kbd">↓</kbd> выбрать</span>
        <span className="flex items-center gap-1"><kbd className="palette-kbd">Enter</kbd> запустить</span>
        <span className="flex items-center gap-1"><kbd className="palette-kbd">Esc</kbd> {submenu ? 'назад' : 'закрыть'}</span>
      </p>
    </dialog>
  );
}

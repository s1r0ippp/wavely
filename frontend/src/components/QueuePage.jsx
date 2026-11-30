import { useState } from 'react';
import TrackList from './TrackList';

/**
 * Очередь с перестановкой. Стрелки остаются для клавиатуры, drag-and-drop —
 * для мыши; оба пути ведут в один и тот же onMove(from, to).
 */
export default function QueuePage({ queue, index, currentKey, isPlaying, likedKeys, onPlay, onMore, onMove, onRemove }) {
  const [dragFrom, setDragFrom] = useState(null);
  const [dragOver, setDragOver] = useState(null);

  const endDrag = () => { setDragFrom(null); setDragOver(null); };

  const drop = (to) => {
    if (dragFrom !== null && dragFrom !== to) onMove(dragFrom, to);
    endDrag();
  };

  return <div className="space-y-3">
    <p className="appearance-muted text-sm">Изменения касаются только очереди, исходный плейлист сохраняет свой порядок.</p>
    {queue.map((track, i) => <div
      key={`${track.source}:${track.id}:${i}`}
      draggable
      onDragStart={(event) => {
        // dataTransfer обязателен: без него Firefox не начинает перетаскивание.
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(i));
        setDragFrom(i);
      }}
      onDragOver={(event) => {
        if (dragFrom === null) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (dragOver !== i) setDragOver(i);
      }}
      onDrop={(event) => { event.preventDefault(); drop(i); }}
      onDragEnd={endDrag}
      data-dragging={dragFrom === i ? 'true' : undefined}
      data-drop-target={dragOver === i && dragFrom !== i ? 'true' : undefined}
      className="queue-row flex items-center gap-1"
    >
      <span className="queue-grip shrink-0 select-none" aria-hidden="true" title="Перетащите, чтобы изменить порядок">⠿</span>
      <div className="min-w-0 flex-1"><TrackList items={[{ track, i }]} currentKey={currentKey} isPlaying={isPlaying} likedKeys={likedKeys} onPlay={onPlay} onMore={onMore} /></div>
      <div className="flex shrink-0 gap-1">
        <button className="appearance-button" disabled={i === 0} aria-label={`Переместить выше: ${track.title}`} onClick={() => onMove(i, i - 1)}>↑</button>
        <button className="appearance-button" disabled={i === queue.length - 1} aria-label={`Переместить ниже: ${track.title}`} onClick={() => onMove(i, i + 1)}>↓</button>
        <button className="appearance-button" disabled={i === index} title={i === index ? 'Текущий трек можно заменить другим' : 'Убрать из очереди'} aria-label={`Убрать из очереди: ${track.title}`} onClick={() => onRemove(i)}>×</button>
      </div>
    </div>)}
    {!queue.length && <p className="appearance-muted py-8 text-center">Очередь пуста</p>}
  </div>;
}

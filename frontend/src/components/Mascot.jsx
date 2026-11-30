import { IconMoon, IconNote, IconSpinner } from './Icons';

export default function Mascot({ isPlaying, isLoading }) {
  // Приоритет: loading > playing > idle
  let state = 'idle';
  if (isLoading) state = 'loading';
  else if (isPlaying) state = 'playing';

  const config = {
    idle:    { Icon: IconMoon,    anim: 'animate-pulse', label: 'Ожидание' },
    loading: { Icon: IconSpinner, anim: 'animate-spin',  label: 'Загрузка' },
    playing: { Icon: IconNote,    anim: 'animate-bounce', label: 'Играет' },
  }[state];

  // TODO (спрайты): замените <config.Icon /> ниже на <img>, например:
  // const sprites = {
  //   idle: '/sprites/idle.png',
  //   loading: '/sprites/loading.png',
  //   playing: '/sprites/playing.png',
  // };
  // <img src={sprites[state]} alt={config.label} className={`h-16 w-16 ${config.anim}`} />
  // Файлы спрайтов кладите в frontend/public/sprites/.
  // Для покадровых спрайтов вместо animate-* используйте свой keyframes со steps().

  return (
    <div className="pointer-events-none fixed bottom-24 right-6 z-50" role="img" aria-label={config.label}>
      <div className="glass flex h-16 w-16 items-center justify-center rounded-full shadow-xl">
        <span
          key={state}
          className={`flex text-white/90 ${config.anim}`}
          style={state === 'playing' ? { animationDuration: '0.7s' } : undefined}
        >
          <config.Icon className="h-7 w-7" />
        </span>
      </div>
    </div>
  );
}

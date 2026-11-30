// Состояние окна, о котором страница сама не узнаёт: backgroundThrottling выключен,
// поэтому document.hidden не становится true при сворачивании или скрытии в трей.
const activity = { visible: true, focused: true };

export const isPageHidden = () => document.hidden || !activity.visible;
// Окно видно, но не в фокусе: анимациям достаточно меньшей частоты кадров.
export const isPageBlurred = () => !activity.focused;

export function setPageActivity(next) {
  const visible = next?.visible !== false;
  const focused = next?.focused !== false;
  if (visible === activity.visible && focused === activity.focused) return;
  activity.visible = visible;
  activity.focused = focused;
  // Существующие обработчики visibilitychange перезапускают или останавливают анимации.
  document.dispatchEvent(new Event('visibilitychange'));
}

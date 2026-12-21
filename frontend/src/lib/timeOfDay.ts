export type TimeOfDay = 'morning' | 'afternoon' | 'evening' | 'night';
export type SceneOverride = 'auto' | TimeOfDay;

export const SCENE_LIST: readonly TimeOfDay[] = ['morning', 'afternoon', 'evening', 'night'];

export const SCENE_IMAGE_URL: Record<TimeOfDay, string> = {
  morning: '/scenes/morning.svg',
  afternoon: '/scenes/afternoon.svg',
  evening: '/scenes/evening.svg',
  night: '/scenes/night.svg',
};

export const SCENE_LABEL: Record<SceneOverride, string> = {
  auto: 'Auto',
  morning: 'Morning',
  afternoon: 'Day',
  evening: 'Evening',
  night: 'Night',
};

export function getTimeOfDay(date: Date = new Date()): TimeOfDay {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'night';
}

export function isSleepyHour(date: Date = new Date()): boolean {
  const hour = date.getHours();
  return hour >= 23 || hour < 5;
}

export const TIME_OF_DAY_BACKGROUND: Record<TimeOfDay, string> = {
  morning: 'bg-gradient-to-b from-amber-950/35 via-sky-950/25 to-zinc-950',
  afternoon: 'bg-gradient-to-b from-sky-950/35 via-zinc-900/40 to-zinc-950',
  evening: 'bg-gradient-to-b from-orange-950/35 via-rose-950/20 to-zinc-950',
  night: 'bg-gradient-to-b from-indigo-950/45 via-slate-950/60 to-zinc-950',
};

export const TIME_OF_DAY_BADGE: Record<TimeOfDay, string> = {
  morning: 'border-amber-500/30 bg-amber-950/40 text-amber-200',
  afternoon: 'border-sky-500/30 bg-sky-950/40 text-sky-200',
  evening: 'border-orange-500/30 bg-orange-950/40 text-orange-200',
  night: 'border-indigo-500/30 bg-indigo-950/50 text-indigo-200',
};

export function formatTimeOfDayBadge(date: Date = new Date()): string {
  if (isSleepyHour(date)) return 'Late night · sleepy';
  const tod = getTimeOfDay(date);
  return tod.charAt(0).toUpperCase() + tod.slice(1);
}

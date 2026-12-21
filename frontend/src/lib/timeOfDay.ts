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
  morning: 'bg-[#2a2122]',
  afternoon: 'bg-[#1a222d]',
  evening: 'bg-[#1e161d]',
  night: 'bg-[#0e1220]',
};

/**
 * Light, palette-matched edge vignette layered over the room SVG so warm
 * morning/evening tones stay rich instead of getting muddied by a dark scrim.
 */
export const TIME_OF_DAY_VIGNETTE: Record<TimeOfDay, string> = {
  morning:
    'bg-[radial-gradient(ellipse_85%_80%_at_38%_45%,transparent_48%,rgba(34,22,20,0.34)_100%)]',
  afternoon:
    'bg-[radial-gradient(ellipse_85%_80%_at_38%_45%,transparent_52%,rgba(14,22,34,0.30)_100%)]',
  evening:
    'bg-[radial-gradient(ellipse_85%_80%_at_38%_45%,transparent_46%,rgba(26,14,22,0.38)_100%)]',
  night:
    'bg-[radial-gradient(ellipse_85%_80%_at_38%_45%,transparent_42%,rgba(6,8,18,0.48)_100%)]',
};

/**
 * Soft radial halo positioned behind Hiyori's silhouette to separate her cleanly
 * from the room wall and unify her with the scene lighting.
 */
export const TIME_OF_DAY_BACKDROP_GLOW: Record<TimeOfDay, string> = {
  morning:
    'bg-[radial-gradient(circle_at_50%_46%,rgba(255,220,168,0.30)_0%,rgba(245,178,120,0.12)_38%,transparent_68%)]',
  afternoon:
    'bg-[radial-gradient(circle_at_50%_46%,rgba(206,236,255,0.26)_0%,rgba(130,192,238,0.10)_38%,transparent_68%)]',
  evening:
    'bg-[radial-gradient(circle_at_50%_46%,rgba(255,182,120,0.30)_0%,rgba(210,104,124,0.12)_38%,transparent_68%)]',
  night:
    'bg-[radial-gradient(circle_at_50%_46%,rgba(247,196,112,0.18)_0%,rgba(92,126,204,0.16)_36%,transparent_68%)]',
};

/**
 * Very subtle directional rim tint over the avatar viewport so Hiyori picks up
 * the room's ambient color temperature (warm window/lamp light) without dulling
 * her crisp anime linework.
 */
export const TIME_OF_DAY_RIM_TINT: Record<TimeOfDay, string> = {
  morning:
    'bg-[linear-gradient(125deg,rgba(255,224,174,0.10)_0%,transparent_46%,rgba(255,214,158,0.12)_100%)]',
  afternoon:
    'bg-[linear-gradient(125deg,rgba(210,238,255,0.08)_0%,transparent_48%,rgba(180,224,255,0.10)_100%)]',
  evening:
    'bg-[linear-gradient(125deg,rgba(255,188,112,0.14)_0%,transparent_44%,rgba(232,126,116,0.11)_100%)]',
  night:
    'bg-[linear-gradient(125deg,rgba(247,198,114,0.14)_0%,transparent_45%,rgba(116,152,232,0.12)_100%)]',
};

export const TIME_OF_DAY_MOTE_COLOR: Record<TimeOfDay, string> = {
  morning: 'bg-amber-100/75 shadow-[0_0_8px_rgba(255,224,162,0.55)]',
  afternoon: 'bg-sky-100/65 shadow-[0_0_8px_rgba(204,236,255,0.45)]',
  evening: 'bg-orange-200/75 shadow-[0_0_10px_rgba(255,178,108,0.55)]',
  night: 'bg-amber-200/60 shadow-[0_0_10px_rgba(247,200,115,0.5)]',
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

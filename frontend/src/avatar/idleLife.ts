import type { AllowedEmotion } from './parameterMap';

export type IdleMood = 'morning' | 'afternoon' | 'evening' | 'night';

export interface IdleMotionChoice {
  group: string;
  index: number;
  label: string;
  weights: Record<IdleMood, number>;
  sleepyWeight: number;
}

export const IDLE_LIFE_TIMING = {
  motionMinMs: 8_000,
  motionMaxMs: 20_000,
  sleepyMotionMinMs: 16_000,
  sleepyMotionMaxMs: 28_000,
  expressionMinMs: 18_000,
  expressionMaxMs: 36_000,
  expressionHoldMs: 2_800,
  sleepyIdleThresholdMs: 120_000, // 2 minutes of inactivity
  yawnIntervalMinMs: 32_000,
  yawnIntervalMaxMs: 55_000,
  yawnDurationMs: 2_600,
} as const;

/**
 * Weighted catalog built from Hiyori's real motion groups in hiyori_free_t08.model3.json.
 * (hiyori_m01=4.7s, m02=5.93s, m03=4.2s, m04=4.37s, m05=8.57s, m06=1.9s, m07=1.6s, m08=4.17s)
 */
export const IDLE_MOTION_CATALOG: readonly IdleMotionChoice[] = [
  {
    group: 'Idle',
    index: 0,
    label: 'gentle sway',
    weights: { morning: 2.0, afternoon: 2.5, evening: 3.0, night: 3.5 },
    sleepyWeight: 4.0,
  },
  {
    group: 'Idle',
    index: 1,
    label: 'look around',
    weights: { morning: 2.5, afternoon: 2.5, evening: 2.5, night: 2.5 },
    sleepyWeight: 2.0,
  },
  {
    group: 'Idle',
    index: 2,
    label: 'long relax',
    weights: { morning: 2.0, afternoon: 2.0, evening: 3.0, night: 3.5 },
    sleepyWeight: 4.0,
  },
  {
    group: 'Flick',
    index: 0,
    label: 'head tilt',
    weights: { morning: 2.5, afternoon: 2.0, evening: 1.0, night: 0.4 },
    sleepyWeight: 0.0,
  },
  {
    group: 'FlickDown',
    index: 0,
    label: 'soft gaze down',
    weights: { morning: 0.8, afternoon: 1.2, evening: 2.2, night: 3.0 },
    sleepyWeight: 3.0,
  },
  {
    group: 'Tap',
    index: 0,
    label: 'quick perk',
    weights: { morning: 1.8, afternoon: 1.2, evening: 0.5, night: 0.2 },
    sleepyWeight: 0.0,
  },
  {
    group: 'Tap@Body',
    index: 0,
    label: 'shift weight',
    weights: { morning: 1.2, afternoon: 1.2, evening: 0.8, night: 0.3 },
    sleepyWeight: 0.2,
  },
  {
    group: 'Flick@Body',
    index: 0,
    label: 'stretch',
    weights: { morning: 2.2, afternoon: 1.5, evening: 1.0, night: 0.5 },
    sleepyWeight: 0.5,
  },
];

const IDLE_EXPRESSION_WEIGHTS: Record<IdleMood, ReadonlyArray<[AllowedEmotion, number]>> = {
  morning: [
    ['happy', 3.0],
    ['thoughtful', 1.0],
    ['neutral', 2.0],
  ],
  afternoon: [
    ['happy', 1.8],
    ['thoughtful', 2.2],
    ['neutral', 2.5],
  ],
  evening: [
    ['thoughtful', 2.0],
    ['shy', 1.5],
    ['happy', 1.2],
    ['neutral', 3.0],
  ],
  night: [
    ['shy', 1.5],
    ['thoughtful', 1.8],
    ['neutral', 4.0],
  ],
};

function randomInRange(min: number, max: number, rng: () => number): number {
  const t = Math.max(0, Math.min(1, rng()));
  return Math.round(min + (max - min) * t);
}

export function nextIdleMotionDelayMs(sleepy: boolean, rng: () => number = Math.random): number {
  return sleepy
    ? randomInRange(IDLE_LIFE_TIMING.sleepyMotionMinMs, IDLE_LIFE_TIMING.sleepyMotionMaxMs, rng)
    : randomInRange(IDLE_LIFE_TIMING.motionMinMs, IDLE_LIFE_TIMING.motionMaxMs, rng);
}

export function nextIdleExpressionDelayMs(rng: () => number = Math.random): number {
  return randomInRange(IDLE_LIFE_TIMING.expressionMinMs, IDLE_LIFE_TIMING.expressionMaxMs, rng);
}

export function nextYawnDelayMs(rng: () => number = Math.random): number {
  return randomInRange(IDLE_LIFE_TIMING.yawnIntervalMinMs, IDLE_LIFE_TIMING.yawnIntervalMaxMs, rng);
}

export function pickWeightedMotion(
  mood: IdleMood,
  sleepy: boolean,
  rng: () => number = Math.random,
): IdleMotionChoice {
  const total = IDLE_MOTION_CATALOG.reduce(
    (sum, item) => sum + (sleepy ? item.sleepyWeight : item.weights[mood]),
    0,
  );
  if (total <= 0) return IDLE_MOTION_CATALOG[0];

  let target = Math.max(0, Math.min(0.999999, rng())) * total;
  for (const item of IDLE_MOTION_CATALOG) {
    const w = sleepy ? item.sleepyWeight : item.weights[mood];
    target -= w;
    if (target <= 0 && w > 0) return item;
  }
  return IDLE_MOTION_CATALOG[0];
}

export function pickIdleExpression(
  mood: IdleMood,
  sleepy: boolean,
  rng: () => number = Math.random,
): AllowedEmotion {
  if (sleepy) return 'neutral';
  const table = IDLE_EXPRESSION_WEIGHTS[mood];
  const total = table.reduce((sum, [, w]) => sum + w, 0);
  let target = Math.max(0, Math.min(0.999999, rng())) * total;
  for (const [emotion, w] of table) {
    target -= w;
    if (target <= 0) return emotion;
  }
  return 'neutral';
}

export function shouldEnterSleepyMode(
  sleepyHour: boolean,
  isIdleState: boolean,
  idleElapsedMs: number,
): boolean {
  return sleepyHour && isIdleState && idleElapsedMs >= IDLE_LIFE_TIMING.sleepyIdleThresholdMs;
}

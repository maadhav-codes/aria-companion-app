import type { IdleMood } from './idleLife';
import type { AllowedEmotion, AvatarState } from './parameterMap';

export type HitAreaKind = 'head' | 'body';

export const TAP_COOLDOWN_MS = 3_000;
export const TAP_REACTION_DISPLAY_MS = 2_600;
export const HIT_ALPHA_THRESHOLD = 20;
export const HEAD_BODY_SPLIT_Y = 0.37;

export interface TapReaction {
  area: HitAreaKind;
  line: string;
  emotion: AllowedEmotion;
  motionGroup: string;
  motionIndex: number;
}

const HEAD_REACTIONS: Record<IdleMood, ReadonlyArray<{ line: string; emotion: AllowedEmotion }>> = {
  morning: [
    { line: 'Hey, careful with the morning hair!', emotion: 'shy' },
    { line: 'Ooh, gentle headpat—good morning!', emotion: 'happy' },
  ],
  afternoon: [
    { line: 'Hey! Taking a break with me?', emotion: 'happy' },
    { line: 'Oh, you startled me a little.', emotion: 'surprised' },
  ],
  evening: [
    { line: 'Mmm, that feels nice after a long day.', emotion: 'shy' },
    { line: 'Heh, still checking on me?', emotion: 'happy' },
  ],
  night: [
    { line: 'Mmm... gentle, please.', emotion: 'shy' },
    { line: 'Quiet night headpats are the best.', emotion: 'happy' },
  ],
};

const BODY_REACTIONS: Record<IdleMood, ReadonlyArray<{ line: string; emotion: AllowedEmotion }>> = {
  morning: [
    { line: 'Yep, I am awake and right here!', emotion: 'happy' },
    { line: 'Hey, that tickles!', emotion: 'surprised' },
  ],
  afternoon: [
    { line: 'Need something, or just poking me?', emotion: 'thoughtful' },
    { line: 'Okay, okay, you got my attention!', emotion: 'happy' },
  ],
  evening: [
    { line: 'Relaxing right here with you.', emotion: 'happy' },
    { line: 'Whoa, sneaky poke!', emotion: 'surprised' },
  ],
  night: [
    { line: 'Still hanging out quietly.', emotion: 'thoughtful' },
    { line: 'Careful, I am getting cozy here.', emotion: 'shy' },
  ],
};

export function resolveHitArea(modelNormY: number, alpha: number): HitAreaKind | null {
  // Ignore clicks on transparent background pixels or outside model bounds.
  if (alpha < HIT_ALPHA_THRESHOLD || modelNormY < 0 || modelNormY > 1) {
    return null;
  }
  return modelNormY < HEAD_BODY_SPLIT_Y ? 'head' : 'body';
}

export function canTriggerTap(
  lastTapMs: number,
  nowMs: number,
  state: AvatarState,
  cooldownMs: number = TAP_COOLDOWN_MS,
): boolean {
  if (state !== 'idle') return false;
  return nowMs - lastTapMs >= cooldownMs;
}

export function pickTapReaction(
  area: HitAreaKind,
  mood: IdleMood,
  rng: () => number = Math.random,
): TapReaction {
  const pool = area === 'head' ? HEAD_REACTIONS[mood] : BODY_REACTIONS[mood];
  const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(rng() * pool.length)));
  const entry = pool[idx];
  return {
    area,
    line: entry.line,
    emotion: entry.emotion,
    motionGroup:
      area === 'head'
        ? idx % 2 === 0
          ? 'Tap'
          : 'Flick'
        : idx % 2 === 0
          ? 'Tap@Body'
          : 'Flick@Body',
    motionIndex: 0,
  };
}

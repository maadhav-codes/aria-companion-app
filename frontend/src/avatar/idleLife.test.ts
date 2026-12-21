import { describe, expect, it } from 'vitest';
import {
  IDLE_LIFE_TIMING,
  nextIdleMotionDelayMs,
  pickIdleExpression,
  pickWeightedMotion,
  shouldEnterSleepyMode,
} from './idleLife';

describe('idleLife', () => {
  it('schedules idle motions in 8-20s normally and slower when sleepy', () => {
    expect(nextIdleMotionDelayMs(false, () => 0)).toBe(IDLE_LIFE_TIMING.motionMinMs);
    expect(nextIdleMotionDelayMs(false, () => 1)).toBe(IDLE_LIFE_TIMING.motionMaxMs);
    expect(nextIdleMotionDelayMs(true, () => 0)).toBe(IDLE_LIFE_TIMING.sleepyMotionMinMs);
    expect(nextIdleMotionDelayMs(true, () => 1)).toBe(IDLE_LIFE_TIMING.sleepyMotionMaxMs);
  });

  it('picks mood-weighted motions and excludes perk/flick motions when sleepy', () => {
    const morning = pickWeightedMotion('morning', false, () => 0.99);
    expect(morning.group).toBe('Flick@Body');

    for (const r of [0, 0.25, 0.5, 0.75, 0.99]) {
      const sleepyPick = pickWeightedMotion('night', true, () => r);
      expect(sleepyPick.sleepyWeight).toBeGreaterThan(0);
    }
  });

  it('gates sleepy mode on BOTH late night and long idle while in idle state', () => {
    expect(shouldEnterSleepyMode(false, true, 300_000)).toBe(false);
    expect(shouldEnterSleepyMode(true, false, 300_000)).toBe(false);
    expect(shouldEnterSleepyMode(true, true, 30_000)).toBe(false);
    expect(shouldEnterSleepyMode(true, true, IDLE_LIFE_TIMING.sleepyIdleThresholdMs)).toBe(true);
  });

  it('returns neutral idle expression when sleepy and soft emotions otherwise', () => {
    expect(pickIdleExpression('night', true, () => 0.1)).toBe('neutral');
    expect(pickIdleExpression('morning', false, () => 0.1)).toBe('happy');
  });
});

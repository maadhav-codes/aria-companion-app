import { describe, expect, it } from 'vitest';
import {
  TAP_COOLDOWN_MS,
  canTriggerTap,
  pickTapReaction,
  resolveHitArea,
} from './tapReactions';

describe('tapReactions', () => {
  it('resolves head vs body hit areas and ignores outer margins', () => {
    expect(resolveHitArea(0.5, 0.25)).toBe('head');
    expect(resolveHitArea(0.5, 0.65)).toBe('body');
    expect(resolveHitArea(0.05, 0.5)).toBeNull();
    expect(resolveHitArea(0.95, 0.5)).toBeNull();
  });

  it('enforces 3s cooldown and blocks during active conversation states', () => {
    expect(canTriggerTap(1000, 1000 + TAP_COOLDOWN_MS - 1, 'idle')).toBe(false);
    expect(canTriggerTap(1000, 1000 + TAP_COOLDOWN_MS, 'idle')).toBe(true);
    expect(canTriggerTap(0, 10_000, 'speaking')).toBe(false);
    expect(canTriggerTap(0, 10_000, 'listening')).toBe(false);
    expect(canTriggerTap(0, 10_000, 'thinking')).toBe(false);
  });

  it('returns mood-appropriate canned reaction with valid Hiyori motion group', () => {
    const head = pickTapReaction('head', 'morning', () => 0);
    expect(head.area).toBe('head');
    expect(head.motionGroup).toBe('Tap');
    expect(head.line.length).toBeGreaterThan(0);

    const body = pickTapReaction('body', 'night', () => 0.99);
    expect(body.area).toBe('body');
    expect(body.motionGroup).toBe('Flick@Body');
    expect(body.line.length).toBeGreaterThan(0);
  });
});

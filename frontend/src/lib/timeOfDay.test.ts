import { describe, expect, it } from 'vitest';
import { formatTimeOfDayBadge, getTimeOfDay, isSleepyHour } from './timeOfDay';

describe('timeOfDay', () => {
  it('maps local hours to morning, afternoon, evening, night', () => {
    expect(getTimeOfDay(new Date(2026, 11, 21, 9, 0))).toBe('morning');
    expect(getTimeOfDay(new Date(2026, 11, 21, 14, 0))).toBe('afternoon');
    expect(getTimeOfDay(new Date(2026, 11, 21, 19, 0))).toBe('evening');
    expect(getTimeOfDay(new Date(2026, 11, 21, 22, 15))).toBe('night');
    expect(getTimeOfDay(new Date(2026, 11, 21, 23, 30))).toBe('night');
    expect(getTimeOfDay(new Date(2026, 11, 21, 2, 0))).toBe('night');
  });

  it('detects sleepy hours after 11pm through 4:59am', () => {
    expect(isSleepyHour(new Date(2026, 11, 21, 22, 59))).toBe(false);
    expect(isSleepyHour(new Date(2026, 11, 21, 23, 0))).toBe(true);
    expect(isSleepyHour(new Date(2026, 11, 21, 3, 45))).toBe(true);
    expect(isSleepyHour(new Date(2026, 11, 21, 5, 0))).toBe(false);
  });

  it('formats badge labels cleanly', () => {
    expect(formatTimeOfDayBadge(new Date(2026, 11, 21, 9, 0))).toBe('Morning');
    expect(formatTimeOfDayBadge(new Date(2026, 11, 21, 22, 15))).toBe('Night');
    expect(formatTimeOfDayBadge(new Date(2026, 11, 21, 23, 30))).toBe('Late night · sleepy');
  });
});

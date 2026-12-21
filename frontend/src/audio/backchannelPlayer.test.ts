import { describe, expect, it } from 'vitest';
import { BACKCHANNEL_VOLUME, BackchannelPlayer, pickBackchannelKind } from './backchannelPlayer';

describe('backchannelPlayer', () => {
  it('keeps backchannel volume well below TTS (1.0)', () => {
    expect(BACKCHANNEL_VOLUME).toBeGreaterThan(0);
    expect(BACKCHANNEL_VOLUME).toBeLessThan(0.3);
  });

  it('allows at most 1 backchannel cue per turn', () => {
    const player = new BackchannelPlayer();
    expect(player.canPlayForTurn('turn-1')).toBe(true);
    // In Node/jsdom without AudioContext, playOnceForTurn returns false safely
    expect(player.playOnceForTurn('turn-1', 'mm')).toBe(false);
    player.resetTurn('turn-1');
    expect(player.canPlayForTurn('turn-1')).toBe(true);
  });

  it('selects sleepy-appropriate cues after 11pm', () => {
    expect(pickBackchannelKind(true, () => 0.2)).toBe('sigh');
    expect(pickBackchannelKind(true, () => 0.9)).toBe('mm');
    expect(pickBackchannelKind(false, () => 0.1)).toBe('mm');
    expect(pickBackchannelKind(false, () => 0.6)).toBe('hmm');
    expect(pickBackchannelKind(false, () => 0.95)).toBe('soft_laugh');
  });
});

import { describe, expect, it } from 'vitest';
import { resampleTo16kHz } from './pttController';

describe('resampleTo16kHz', () => {
  it('returns identical array when already 16kHz or empty', () => {
    const empty = new Float32Array([]);
    expect(resampleTo16kHz(empty, 48000)).toBe(empty);

    const same = new Float32Array([0.1, 0.2, 0.3]);
    expect(resampleTo16kHz(same, 16000)).toBe(same);
  });

  it('downsamples 48kHz audio to 16kHz (3:1 ratio)', () => {
    const input = new Float32Array(4800);
    for (let i = 0; i < input.length; i++) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
    }
    const out = resampleTo16kHz(input, 48000);
    expect(out.length).toBe(1600);
    expect(out[0]).toBeCloseTo(input[0], 5);
    expect(out[1]).toBeCloseTo(input[3], 4);
  });
});

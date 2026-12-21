import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RMS_CONFIG,
  EMOTION_PRESETS,
  clampParam,
  computeRms,
  dumpModelParameters,
  isAllowedEmotion,
  stepMouthOpen,
  type CoreModelLike,
} from './parameterMap';

describe('avatar parameterMap helpers', () => {
  it('dumps real parameter bounds and clamps all writes safely', () => {
    const fakeCore: CoreModelLike = {
      getParameterCount: () => 2,
      getParameterMinimumValue: (i) => (i === 0 ? 0 : -30),
      getParameterMaximumValue: (i) => (i === 0 ? 1 : 30),
      getParameterDefaultValue: () => 0,
      setParameterValueById: () => undefined,
      addParameterValueById: () => undefined,
      _model: { parameters: { ids: ['ParamMouthOpenY', 'ParamAngleZ'] } },
    };

    const bounds = dumpModelParameters(fakeCore);
    expect(bounds.size).toBe(2);
    expect(clampParam(bounds, 'ParamMouthOpenY', 2.5)).toBe(1);
    expect(clampParam(bounds, 'ParamMouthOpenY', -0.4)).toBe(0);
    expect(clampParam(bounds, 'ParamAngleZ', -45)).toBe(-30);
    expect(clampParam(bounds, 'ParamDoesNotExist', 0.5)).toBeNull();
  });

  it('computes RMS and smooths mouth open faster on attack than release', () => {
    expect(computeRms(new Float32Array([]))).toBe(0);
    expect(computeRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 5);

    // Silence below noise floor stays closed
    expect(stepMouthOpen(0, 0.005, DEFAULT_RMS_CONFIG)).toBe(0);

    // Loud syllable opens faster (attack = 0.45)
    const opened = stepMouthOpen(0, 0.25, DEFAULT_RMS_CONFIG);
    expect(opened).toBeGreaterThan(0.4);

    // Dropping to silence decays more gently (release = 0.20)
    const closing = stepMouthOpen(opened, 0, DEFAULT_RMS_CONFIG);
    expect(closing).toBeCloseTo(opened * (1 - DEFAULT_RMS_CONFIG.release), 5);
    expect(closing).toBeGreaterThan(0);
  });

  it('validates allowlisted emotion presets', () => {
    expect(isAllowedEmotion('happy')).toBe(true);
    expect(isAllowedEmotion('NEUTRAL')).toBe(true);
    expect(isAllowedEmotion('evil_grin')).toBe(false);
    expect(EMOTION_PRESETS.happy.ownsEyes).toBe(true);
    expect(EMOTION_PRESETS.thoughtful.ownsEyes).toBe(false);
  });
});

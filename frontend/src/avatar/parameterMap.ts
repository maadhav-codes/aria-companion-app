export type AvatarState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error';

export type AllowedEmotion = 'happy' | 'sad' | 'thoughtful' | 'surprised' | 'shy' | 'neutral';

export interface ParameterBounds {
  id: string;
  min: number;
  max: number;
  defaultValue: number;
}

export interface CoreModelLike {
  getParameterCount(): number;
  getParameterValueByIndex?(index: number): number;
  getParameterMinimumValue(index: number): number;
  getParameterMaximumValue(index: number): number;
  getParameterDefaultValue(index: number): number;
  setParameterValueById(id: string, value: number, weight?: number): void;
  addParameterValueById(id: string, value: number, weight?: number): void;
  setPartOpacityById?(id: string, opacity: number): void;
  _model?: {
    parameters?: {
      ids?: string[];
    };
    parts?: {
      ids?: string[];
    };
  };
}

export interface RmsLipSyncConfig {
  noiseFloor: number;
  gain: number;
  attack: number;
  release: number;
}

export const DEFAULT_RMS_CONFIG: RmsLipSyncConfig = {
  noiseFloor: 0.015,
  gain: 4.5,
  attack: 0.45,
  release: 0.2,
};

export const AVATAR_TIMING = {
  maxDpr: 1.5,
  deltaClampMs: 50,
  emotionMinHoldMs: 800,
  neutralResetMs: 3500,
  thinkingEaseMs: 200,
} as const;

export const ALLOWED_EMOTIONS: ReadonlySet<string> = new Set<AllowedEmotion>([
  'happy',
  'sad',
  'thoughtful',
  'surprised',
  'shy',
  'neutral',
]);

/**
 * Parameter presets for Hiyori (hiyori_free_t08.model3.json has no .exp3.json files).
 * Keys match real IDs from hiyori_free_t08.cdi3.json; missing params are skipped safely.
 */
export interface EmotionPreset {
  ownsEyes: boolean;
  values: Partial<Record<string, number>>;
}

export const EMOTION_PRESETS: Record<AllowedEmotion, EmotionPreset> = {
  neutral: {
    ownsEyes: false,
    values: {},
  },
  happy: {
    ownsEyes: true,
    values: {
      ParamEyeLSmile: 0.85,
      ParamEyeRSmile: 0.85,
      ParamEyeLOpen: 0.78,
      ParamEyeROpen: 0.78,
      ParamMouthForm: 1.0,
      ParamCheek: 0.4,
      ParamBrowLForm: 0.3,
      ParamBrowRForm: 0.3,
    },
  },
  sad: {
    ownsEyes: true,
    values: {
      ParamEyeLOpen: 0.62,
      ParamEyeROpen: 0.62,
      ParamMouthForm: -0.9,
      ParamBrowLForm: -0.7,
      ParamBrowRForm: -0.7,
      ParamAngleY: -6,
    },
  },
  thoughtful: {
    ownsEyes: false,
    values: {
      ParamEyeBallX: 0.35,
      ParamEyeBallY: 0.25,
      ParamBrowLForm: -0.25,
      ParamBrowRForm: 0.15,
      ParamMouthForm: -0.2,
      ParamAngleZ: 6,
    },
  },
  surprised: {
    ownsEyes: true,
    values: {
      ParamEyeLOpen: 1.25,
      ParamEyeROpen: 1.25,
      ParamBrowLForm: 0.65,
      ParamBrowRForm: 0.65,
      ParamMouthForm: 0.0,
      ParamAngleY: 3,
    },
  },
  shy: {
    ownsEyes: true,
    values: {
      ParamCheek: 1.0,
      ParamEyeLOpen: 0.75,
      ParamEyeROpen: 0.75,
      ParamEyeBallX: -0.35,
      ParamEyeBallY: -0.2,
      ParamMouthForm: 0.35,
      ParamAngleZ: -7,
      ParamAngleY: -4,
    },
  },
};

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function dumpModelParameters(coreModel: CoreModelLike): Map<string, ParameterBounds> {
  const map = new Map<string, ParameterBounds>();
  const count = coreModel.getParameterCount();
  const ids = coreModel._model?.parameters?.ids ?? [];

  for (let i = 0; i < count; i++) {
    const id = ids[i];
    if (!id) continue;
    map.set(id, {
      id,
      min: coreModel.getParameterMinimumValue(i),
      max: coreModel.getParameterMaximumValue(i),
      defaultValue: coreModel.getParameterDefaultValue(i),
    });
  }
  return map;
}

export function clampParam(
  bounds: ReadonlyMap<string, ParameterBounds>,
  id: string,
  value: number,
): number | null {
  const entry = bounds.get(id);
  if (!entry) return null;
  return clamp(value, entry.min, entry.max);
}

export function setParamClamped(
  coreModel: CoreModelLike,
  bounds: ReadonlyMap<string, ParameterBounds>,
  id: string,
  value: number,
  weight = 1,
): boolean {
  const clamped = clampParam(bounds, id, value);
  if (clamped === null) return false;
  coreModel.setParameterValueById(id, clamped, weight);
  return true;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.sqrt(sum / samples.length);
}

export function stepMouthOpen(
  previous: number,
  rms: number,
  cfg: RmsLipSyncConfig = DEFAULT_RMS_CONFIG,
): number {
  const targetOpen = clamp((rms - cfg.noiseFloor) * cfg.gain, 0, 1);
  const coeff = targetOpen > previous ? cfg.attack : cfg.release;
  return previous + (targetOpen - previous) * coeff;
}

export function isAllowedEmotion(tag: string): tag is AllowedEmotion {
  return ALLOWED_EMOTIONS.has(tag.trim().toLowerCase());
}

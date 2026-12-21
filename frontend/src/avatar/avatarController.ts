import * as PIXI from 'pixi.js';
import { Live2DModel } from 'pixi-live2d-display/cubism4';
import {
  AVATAR_TIMING,
  DEFAULT_RMS_CONFIG,
  EMOTION_PRESETS,
  clamp,
  computeRms,
  dumpModelParameters,
  isAllowedEmotion,
  setParamClamped,
  stepMouthOpen,
  type AllowedEmotion,
  type AvatarState,
  type CoreModelLike,
  type ParameterBounds,
  type RmsLipSyncConfig,
} from './parameterMap';

// pixi-live2d-display expects global PIXI for ticker registration.
(window as unknown as { PIXI: typeof PIXI }).PIXI = PIXI;

export interface AvatarControllerOptions {
  container: HTMLElement;
  modelUrl: string;
  rmsConfig?: RmsLipSyncConfig;
  onStateChange?: (state: AvatarState) => void;
  onReady?: (paramCount: number) => void;
  onError?: (message: string) => void;
}

/**
 * Single Pixi ticker controller driving Hiyori Live2D:
 * - Delta time clamped to 50ms so tab refocus never explodes physics.
 * - All parameter writes occur in `beforeModelUpdate` (after motion/physics, before mesh commit).
 * - Calibrated RMS mouth flap from Web Audio AnalyserNode (fftSize = 256).
 * - <150ms thinking tilt + blink, idle breathing, heavily damped cursor gaze
 *   (disabled during speaking/thinking and under prefers-reduced-motion).
 * - Allowlisted emotion presets with 800ms minimum hold and cancelable 3500ms neutral reset.
 */
export class AvatarController {
  private readonly container: HTMLElement;
  private readonly modelUrl: string;
  private readonly rmsConfig: RmsLipSyncConfig;
  private readonly onStateChange?: (state: AvatarState) => void;
  private readonly onReady?: (paramCount: number) => void;
  private readonly onError?: (message: string) => void;

  private app: PIXI.Application | null = null;
  private model: Live2DModel | null = null;
  private bounds: Map<string, ParameterBounds> = new Map();
  private destroyed = false;

  private state: AvatarState = 'idle';
  private targetEmotion: AllowedEmotion = 'neutral';
  private activeEmotion: AllowedEmotion = 'neutral';
  private emotionBlend = 0; // 0 = neutral, 1 = activeEmotion
  private lastEmotionChangeMs = 0;
  private neutralResetTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepy = false;

  private thinkingBlend = 0;
  private listeningBlend = 0;
  private smoothedMouth = 0;
  private gazeTargetX = 0;
  private gazeTargetY = 0;
  private gazeX = 0;
  private gazeY = 0;
  private reducedMotion = false;
  private motionMedia: MediaQueryList | null = null;
  private breathPhase = 0;

  private analyser: AnalyserNode | null = null;
  private analyserData: Float32Array | null = null;
  private isAudioPlayingFn: () => boolean = () => false;

  private resizeObserver: ResizeObserver | null = null;
  private lastWidth = 0;
  private lastHeight = 0;
  private needsResize = false;

  constructor(options: AvatarControllerOptions) {
    this.container = options.container;
    this.modelUrl = options.modelUrl;
    this.rmsConfig = options.rmsConfig ?? DEFAULT_RMS_CONFIG;
    this.onStateChange = options.onStateChange;
    this.onReady = options.onReady;
    this.onError = options.onError;
  }

  public async init(): Promise<void> {
    if (this.destroyed) return;

    const cubismCore = (window as unknown as { Live2DCubismCore?: unknown }).Live2DCubismCore;
    if (!cubismCore) {
      this.onError?.('Live2D Cubism Core runtime missing (/live2d/live2dcubismcore.min.js).');
      return;
    }

    this.motionMedia = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reducedMotion = this.motionMedia.matches;
    this.motionMedia.addEventListener('change', this.handleReducedMotionChange);

    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, AVATAR_TIMING.maxDpr);

    this.app = new PIXI.Application({
      width,
      height,
      backgroundAlpha: 0,
      antialias: true,
      autoStart: false,
      resolution: dpr,
      autoDensity: true,
    });

    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.container.appendChild(view);

    try {
      const model = await Live2DModel.from(this.modelUrl, {
        autoInteract: false,
        autoUpdate: false,
      });
      if (this.destroyed) {
        model.destroy();
        return;
      }
      this.model = model;
      this.app.stage.addChild(model as unknown as PIXI.DisplayObject);

      const internal = model.internalModel as unknown as {
        coreModel: CoreModelLike;
        on: (event: string, fn: () => void) => void;
      };
      // Compatibility shim for Live2D Cubism 5 Core, which moved `renderOrders`
      // from `model.drawables.renderOrders` to `model.renderOrders`.
      const rawModel = (
        internal.coreModel as unknown as {
          _model?: {
            drawables?: { renderOrders?: Int32Array };
            renderOrders?: Int32Array;
          };
        }
      )._model;
      if (rawModel?.drawables && !rawModel.drawables.renderOrders && rawModel.renderOrders) {
        Object.defineProperty(rawModel.drawables, 'renderOrders', {
          configurable: true,
          get: () => rawModel.renderOrders,
        });
      }

      this.bounds = dumpModelParameters(internal.coreModel);
      console.info(
        `[Avatar] Loaded ${this.modelUrl} (${this.bounds.size} parameters)`,
        Array.from(this.bounds.values())
      );

      // Apply procedural overrides AFTER motion/blink/physics and BEFORE coreModel.update().
      internal.on('beforeModelUpdate', () => {
        this.applyOverrides(internal.coreModel);
      });

      this.layoutModel();

      this.resizeObserver = new ResizeObserver(() => {
        this.needsResize = true;
      });
      this.resizeObserver.observe(this.container);
      window.addEventListener('pointermove', this.handlePointerMove, { passive: true });

      // Single Pixi ticker loop drives update + overrides + render.
      this.app.ticker.add(this.tick);
      this.app.ticker.start();
      this.onReady?.(this.bounds.size);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load Live2D model.';
      this.onError?.(msg);
    }
  }

  public resize(): void {
    if (!this.app || this.destroyed) return;
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    if (width === this.lastWidth && height === this.lastHeight) return;
    this.lastWidth = width;
    this.lastHeight = height;
    this.app.renderer.resize(width, height);
    this.layoutModel();
  }

  private layoutModel(): void {
    if (!this.app || !this.model) return;
    const width = this.app.renderer.width / this.app.renderer.resolution;
    const height = this.app.renderer.height / this.app.renderer.resolution;
    // Frame Hiyori comfortably from waist/upper-torso up inside the split pane.
    const modelW = this.model.internalModel.width || 1000;
    const modelH = this.model.internalModel.height || 1000;
    const scaleByH = (height * 1.18) / modelH;
    const scaleByW = (width * 0.95) / modelW;
    const scale = Math.min(scaleByH, scaleByW);
    this.model.scale.set(scale);
    this.model.anchor.set(0.5, 0.25);
    this.model.position.set(width * 0.5, height * 0.34);
  }

  public setSleepy(sleepy: boolean): void {
    this.sleepy = sleepy;
  }

  public setState(next: AvatarState): void {
    if (this.state === next) return;
    if (next === 'thinking' || next === 'listening' || next === 'speaking') {
      this.cancelNeutralReset();
    }
    this.state = next;
    this.onStateChange?.(next);
  }

  public setEmotion(rawTag: string): void {
    const normalized = rawTag.trim().toLowerCase();
    if (!isAllowedEmotion(normalized)) return;

    this.cancelNeutralReset();
    const now = performance.now();
    if (
      normalized !== this.activeEmotion &&
      normalized !== 'neutral' &&
      this.activeEmotion !== 'neutral' &&
      now - this.lastEmotionChangeMs < AVATAR_TIMING.emotionMinHoldMs
    ) {
      // Minimum 800ms hold prevents expression flicker from tag spam.
      this.targetEmotion = normalized;
      return;
    }

    this.activeEmotion = normalized;
    this.targetEmotion = normalized;
    this.lastEmotionChangeMs = now;
  }

  public notifyAudioQueueEmpty(): void {
    this.cancelNeutralReset();
    this.neutralResetTimer = setTimeout(() => {
      this.neutralResetTimer = null;
      this.activeEmotion = 'neutral';
      this.targetEmotion = 'neutral';
      if (this.state === 'speaking') {
        this.setState('idle');
      }
    }, AVATAR_TIMING.neutralResetMs);
  }

  public cancelNeutralReset(): void {
    if (this.neutralResetTimer !== null) {
      clearTimeout(this.neutralResetTimer);
      this.neutralResetTimer = null;
    }
  }

  public setAnalyser(analyser: AnalyserNode | null, isPlayingFn?: () => boolean): void {
    this.analyser = analyser;
    if (analyser) {
      analyser.fftSize = 256;
      this.analyserData = new Float32Array(analyser.fftSize);
    } else {
      this.analyserData = null;
    }
    this.isAudioPlayingFn = isPlayingFn ?? (() => Boolean(analyser));
  }

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.reducedMotion) return;
    const rect = this.container.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.4;
    const nx = (e.clientX - cx) / Math.max(200, window.innerWidth * 0.5);
    const ny = (cy - e.clientY) / Math.max(200, window.innerHeight * 0.5);
    this.gazeTargetX = clamp(nx, -1, 1);
    this.gazeTargetY = clamp(ny, -1, 1);
  };

  private handleReducedMotionChange = (e: MediaQueryListEvent): void => {
    this.reducedMotion = e.matches;
    if (this.reducedMotion) {
      this.gazeTargetX = 0;
      this.gazeTargetY = 0;
      this.gazeX = 0;
      this.gazeY = 0;
    }
  };

  private tick = (): void => {
    if (!this.app || !this.model || this.destroyed) return;

    if (this.needsResize) {
      this.needsResize = false;
      this.resize();
    }

    // Clamp delta to max 50ms so tab refocus doesn't explode physics.
    const dtMs = Math.min(AVATAR_TIMING.deltaClampMs, Math.max(0, this.app.ticker.deltaMS));
    const dt = dtMs / 1000;

    // Respect minimum emotion hold once elapsed.
    if (
      this.targetEmotion !== this.activeEmotion &&
      performance.now() - this.lastEmotionChangeMs >= AVATAR_TIMING.emotionMinHoldMs
    ) {
      this.activeEmotion = this.targetEmotion;
      this.lastEmotionChangeMs = performance.now();
    }

    // Smooth state/emotion blends
    const thinkingTarget = this.state === 'thinking' ? 1 : 0;
    const listeningTarget = this.state === 'listening' ? 1 : 0;
    const thinkingStep = dtMs / AVATAR_TIMING.thinkingEaseMs;
    this.thinkingBlend += (thinkingTarget - this.thinkingBlend) * Math.min(1, thinkingStep);
    this.listeningBlend += (listeningTarget - this.listeningBlend) * Math.min(1, thinkingStep);

    const emotionTarget = this.activeEmotion === 'neutral' ? 0 : 1;
    this.emotionBlend += (emotionTarget - this.emotionBlend) * Math.min(1, dt * 6);

    // RMS lip-sync sampled inside single Pixi ticker loop
    const playing = this.analyser !== null && this.analyserData !== null && this.isAudioPlayingFn();
    if (playing && this.analyser && this.analyserData) {
      this.analyser.getFloatTimeDomainData(this.analyserData as Float32Array<ArrayBuffer>);
      const rms = computeRms(this.analyserData);
      this.smoothedMouth = stepMouthOpen(this.smoothedMouth, rms, this.rmsConfig);
    } else {
      // Decay gently to closed only when audio queue is empty / stopped.
      this.smoothedMouth = stepMouthOpen(this.smoothedMouth, 0, this.rmsConfig);
      if (this.smoothedMouth < 0.004) this.smoothedMouth = 0;
    }

    // Heavily damped gaze (paused during speaking/thinking and under reduced motion)
    const allowGaze =
      !this.reducedMotion && this.state !== 'speaking' && this.state !== 'thinking';
    const tx = allowGaze ? this.gazeTargetX : 0;
    const ty = allowGaze ? this.gazeTargetY : 0;
    const damp = Math.min(1, dt * 3.5);
    this.gazeX += (tx - this.gazeX) * damp;
    this.gazeY += (ty - this.gazeY) * damp;

    if (!this.reducedMotion) {
      this.breathPhase += dt * 1.4;
    }

    // Drive Live2D motion/blink/physics -> triggers `beforeModelUpdate` -> commits mesh.
    try {
      this.model.update(dtMs);
      this.app.renderer.render(this.app.stage);
    } catch (err) {
      const stack = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[Avatar] Render loop error:', stack);
      this.app.ticker.stop();
      this.onError?.(stack.split('\n').slice(0, 3).join(' | '));
    }
  };

  private applyOverrides(coreModel: CoreModelLike): void {
    // 1. Subtle breathing sine wave (small amplitude so it never reads as panting).
    if (!this.reducedMotion && this.bounds.has('ParamBreath')) {
      setParamClamped(
        coreModel,
        this.bounds,
        'ParamBreath',
        0.5 + 0.25 * Math.sin(this.breathPhase)
      );
    }

    // 2. Heavily damped cursor gaze (only when idle/listening & motion allowed).
    if (Math.abs(this.gazeX) > 0.001 || Math.abs(this.gazeY) > 0.001) {
      setParamClamped(coreModel, this.bounds, 'ParamEyeBallX', this.gazeX * 0.75);
      setParamClamped(coreModel, this.bounds, 'ParamEyeBallY', this.gazeY * 0.6);
      setParamClamped(coreModel, this.bounds, 'ParamAngleX', this.gazeX * 8, 0.45);
      setParamClamped(coreModel, this.bounds, 'ParamAngleY', this.gazeY * 5, 0.45);
    }

    // 3. <150ms thinking tilt (gentle head tilt, clamped to safe range)
    if (this.thinkingBlend > 0.01) {
      setParamClamped(coreModel, this.bounds, 'ParamAngleZ', -8 * this.thinkingBlend, 0.75);
      setParamClamped(coreModel, this.bounds, 'ParamAngleX', 5 * this.thinkingBlend, 0.5);
      setParamClamped(coreModel, this.bounds, 'ParamEyeBallY', 0.25 * this.thinkingBlend, 0.6);
    }

    // 4. Listening slight forward/attention tilt
    if (this.listeningBlend > 0.01) {
      setParamClamped(coreModel, this.bounds, 'ParamAngleZ', 4 * this.listeningBlend, 0.5);
      setParamClamped(coreModel, this.bounds, 'ParamAngleY', 2 * this.listeningBlend, 0.4);
    }

    // 5. Emotion preset (expression owns Eye Open when ownsEyes=true; blink owns it otherwise)
    if (this.emotionBlend > 0.01 && this.activeEmotion !== 'neutral') {
      const preset = EMOTION_PRESETS[this.activeEmotion];
      for (const [paramId, targetVal] of Object.entries(preset.values)) {
        if (targetVal === undefined) continue;
        setParamClamped(coreModel, this.bounds, paramId, targetVal, this.emotionBlend);
      }
    } else if (this.sleepy && this.state === 'idle' && this.emotionBlend < 0.05) {
      // Subtle drowsier eyelid rest pose after 11pm during calm idle.
      setParamClamped(coreModel, this.bounds, 'ParamEyeLOpen', 0.78, 0.55);
      setParamClamped(coreModel, this.bounds, 'ParamEyeROpen', 0.78, 0.55);
      setParamClamped(coreModel, this.bounds, 'ParamAngleY', -3, 0.35);
    }

    // 6. Calibrated RMS mouth flap (only overrides when open or decaying)
    if (this.smoothedMouth > 0.001 || this.state === 'speaking') {
      setParamClamped(coreModel, this.bounds, 'ParamMouthOpenY', this.smoothedMouth);
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.cancelNeutralReset();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener('pointermove', this.handlePointerMove);
    this.motionMedia?.removeEventListener('change', this.handleReducedMotionChange);
    if (this.app) {
      this.app.ticker.remove(this.tick);
      this.app.ticker.stop();
      if (this.model) {
        this.model.destroy();
        this.model = null;
      }
      this.app.destroy(true, { children: true, texture: true, baseTexture: true });
      this.app = null;
    }
  }
}

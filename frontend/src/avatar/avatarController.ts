import * as PIXI from 'pixi.js';
import { Live2DModel } from 'pixi-live2d-display/cubism4';
import {
  IDLE_LIFE_TIMING,
  nextIdleExpressionDelayMs,
  nextIdleMotionDelayMs,
  nextYawnDelayMs,
  pickIdleExpression,
  pickWeightedMotion,
  shouldEnterSleepyMode,
  type IdleMood,
} from './idleLife';
import {
  TAP_REACTION_DISPLAY_MS,
  canTriggerTap,
  pickTapReaction,
  resolveHitArea,
  type HitAreaKind,
  type TapReaction,
} from './tapReactions';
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
  onTapReaction?: (reaction: TapReaction | null) => void;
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
  private readonly onTapReaction?: (reaction: TapReaction | null) => void;

  private app: PIXI.Application | null = null;
  private model: Live2DModel | null = null;
  private bounds: Map<string, ParameterBounds> = new Map();
  private partIds: Set<string> = new Set();
  private motionGroups: Map<string, number> = new Map();
  private destroyed = false;

  private state: AvatarState = 'idle';
  private targetEmotion: AllowedEmotion = 'neutral';
  private activeEmotion: AllowedEmotion = 'neutral';
  private emotionBlend = 0; // 0 = neutral, 1 = activeEmotion
  private lastEmotionChangeMs = 0;
  private neutralResetTimer: ReturnType<typeof setTimeout> | null = null;
  private mood: IdleMood = 'afternoon';
  private sleepyHour = false;
  private isSleepyMode = false;
  private lastActivityMs = performance.now();

  private idleMotionTimer: ReturnType<typeof setTimeout> | null = null;
  private idleExpressionTimer: ReturnType<typeof setTimeout> | null = null;
  private idleExpressionRevertTimer: ReturnType<typeof setTimeout> | null = null;
  private yawnTimer: ReturnType<typeof setTimeout> | null = null;
  private yawnActive = false;
  private yawnProgress = 0;
  private lastTapMs = -Infinity;
  private tapReactionTimer: ReturnType<typeof setTimeout> | null = null;

  private speakingBlend = 0;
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
  private hoverClientX: number | null = null;
  private hoverClientY: number | null = null;
  private hoverDirty = false;
  private isHoveringModel = false;
  private lastHoverCheckMs = 0;

  constructor(options: AvatarControllerOptions) {
    this.container = options.container;
    this.modelUrl = options.modelUrl;
    this.rmsConfig = options.rmsConfig ?? DEFAULT_RMS_CONFIG;
    this.onStateChange = options.onStateChange;
    this.onReady = options.onReady;
    this.onError = options.onError;
    this.onTapReaction = options.onTapReaction;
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

    const view = this.app.view;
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
      this.partIds = new Set(internal.coreModel._model?.parts?.ids ?? []);
      const defs = (
        internal as unknown as {
          motionManager?: { definitions?: Record<string, unknown[]> };
        }
      ).motionManager?.definitions;
      this.motionGroups = new Map();
      if (defs) {
        for (const [group, items] of Object.entries(defs)) {
          if (Array.isArray(items) && items.length > 0) {
            this.motionGroups.set(group, items.length);
          }
        }
      }
      console.info(
        `[Avatar] Loaded ${this.modelUrl} (${this.bounds.size} parameters, ${this.partIds.size} parts, ${this.motionGroups.size} motion groups)`,
        Array.from(this.bounds.values()),
      );

      // Apply physics-driving inputs (head/body angles, breath, gaze, mouth, brows, debug pulses)
      // AFTER motion and BEFORE saveParameters() + physics.evaluate(), so EVERY model's
      // physics3.json (especially Yachiyo's 99-group solver) actually reacts to them!
      internal.on('afterMotionUpdate', () => {
        this.applyPhysicsInputs(internal.coreModel);
      });

      // Apply final eyelid/emotion/mouth overrides AFTER blink/physics and BEFORE coreModel.update().
      internal.on('beforeModelUpdate', () => {
        this.applyFinalOverrides(internal.coreModel);
      });

      this.layoutModel();

      this.resizeObserver = new ResizeObserver(() => {
        this.needsResize = true;
      });
      this.resizeObserver.observe(this.container);
      window.addEventListener('pointermove', this.handlePointerMove, {
        passive: true,
      });
      view.addEventListener('pointerleave', this.handlePointerLeave, {
        passive: true,
      });

      // Single Pixi ticker loop drives update + overrides + render.
      this.app.ticker.add(this.tick);
      this.app.ticker.start();
      if (!this.reducedMotion) {
        this.playMotionIfAvailable('Greeting');
      }
      this.scheduleIdleTimers();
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
    // Frame comfortably from waist/upper-torso up inside the split pane.
    const modelW = this.model.internalModel.width || 1000;
    const modelH = this.model.internalModel.height || 1000;
    const isTallModel = modelH / modelW > 1.8;
    const heightFactor = isTallModel ? 1.48 : 1.18;
    const anchorY = isTallModel ? 0.22 : 0.25;
    const posY = isTallModel ? 0.3 : 0.34;
    const scaleByH = (height * heightFactor) / modelH;
    const scaleByW = (width * 0.95) / modelW;
    const scale = Math.min(scaleByH, scaleByW);
    this.model.scale.set(scale);
    this.model.anchor.set(0.5, anchorY);
    this.model.position.set(width * 0.5, height * posY);
  }

  public setMood(mood: IdleMood): void {
    this.mood = mood;
  }

  public setSleepy(sleepyHour: boolean, immediate = false): void {
    this.sleepyHour = sleepyHour;
    if (!sleepyHour) {
      if (this.isSleepyMode) {
        this.exitSleepyMode();
      }
      return;
    }
    if (immediate) {
      this.state = 'idle';
      this.activeEmotion = 'neutral';
      this.targetEmotion = 'neutral';
      this.isSleepyMode = true;
      this.yawnActive = true;
      this.yawnProgress = 0;
      this.onStateChange?.('idle');
    }
  }

  public notifyUserActivity(): void {
    this.lastActivityMs = performance.now();
    if (this.isSleepyMode) {
      this.exitSleepyMode();
    }
  }

  private exitSleepyMode(): void {
    this.isSleepyMode = false;
    this.yawnActive = false;
    this.yawnProgress = 0;
    if (this.yawnTimer !== null) {
      clearTimeout(this.yawnTimer);
      this.yawnTimer = null;
    }
  }

  private clearIdleTimers(): void {
    if (this.idleMotionTimer !== null) {
      clearTimeout(this.idleMotionTimer);
      this.idleMotionTimer = null;
    }
    if (this.idleExpressionTimer !== null) {
      clearTimeout(this.idleExpressionTimer);
      this.idleExpressionTimer = null;
    }
    if (this.idleExpressionRevertTimer !== null) {
      clearTimeout(this.idleExpressionRevertTimer);
      this.idleExpressionRevertTimer = null;
    }
    if (this.yawnTimer !== null) {
      clearTimeout(this.yawnTimer);
      this.yawnTimer = null;
    }
  }

  private scheduleIdleTimers(): void {
    if (this.destroyed || this.reducedMotion || this.state !== 'idle') return;
    if (this.idleMotionTimer === null) {
      this.idleMotionTimer = setTimeout(() => {
        this.idleMotionTimer = null;
        this.runIdleMotionTick();
      }, nextIdleMotionDelayMs(this.isSleepyMode));
    }
    if (this.idleExpressionTimer === null) {
      this.idleExpressionTimer = setTimeout(() => {
        this.idleExpressionTimer = null;
        this.runIdleExpressionTick();
      }, nextIdleExpressionDelayMs());
    }
  }

  private playMotionIfAvailable(group: string, index?: number): boolean {
    if (!this.model || this.reducedMotion) return false;
    const count = this.motionGroups.get(group);
    if (!count || count <= 0) return false;
    const chosen = index !== undefined ? index % count : Math.floor(Math.random() * count);
    void this.model.motion(group, chosen);
    return true;
  }

  private runIdleMotionTick(): void {
    if (this.destroyed || this.reducedMotion || this.state !== 'idle' || !this.model) return;
    if (!this.playMotionIfAvailable('Idle')) {
      const choice = pickWeightedMotion(this.mood, this.isSleepyMode);
      this.playMotionIfAvailable(choice.group, choice.index);
    }
    this.scheduleIdleTimers();
  }

  private runIdleExpressionTick(): void {
    if (this.destroyed || this.reducedMotion || this.state !== 'idle') return;
    const candidate = pickIdleExpression(this.mood, this.isSleepyMode);
    if (candidate !== 'neutral' && this.activeEmotion === 'neutral') {
      this.activeEmotion = candidate;
      this.targetEmotion = candidate;
      this.lastEmotionChangeMs = performance.now();
      this.idleExpressionRevertTimer = setTimeout(() => {
        this.idleExpressionRevertTimer = null;
        if (this.state === 'idle' && this.activeEmotion === candidate) {
          this.activeEmotion = 'neutral';
          this.targetEmotion = 'neutral';
          this.lastEmotionChangeMs = performance.now();
        }
      }, IDLE_LIFE_TIMING.expressionHoldMs);
    }
    this.scheduleIdleTimers();
  }

  private scheduleYawn(): void {
    if (this.destroyed || this.reducedMotion || !this.isSleepyMode || this.yawnTimer !== null) {
      return;
    }
    this.yawnTimer = setTimeout(() => {
      this.yawnTimer = null;
      if (this.destroyed || this.reducedMotion || !this.isSleepyMode || this.state !== 'idle') {
        return;
      }
      this.yawnActive = true;
      this.yawnProgress = 0;
      this.playMotionIfAvailable('Sleepy');
    }, nextYawnDelayMs());
  }

  private hitTestModel(clientX: number, clientY: number, rerender = true): HitAreaKind | null {
    if (!this.app || !this.model || this.destroyed) return null;

    const view = this.app.view;
    const rect = view.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    if (localX < 0 || localX > rect.width || localY < 0 || localY > rect.height) {
      return null;
    }

    // Fast bounding-box rejection before reading back WebGL pixels.
    const bounds = this.model.getBounds();
    if (!bounds.contains(localX, localY)) {
      return null;
    }

    const renderer = this.app.renderer as PIXI.Renderer;
    const gl = renderer.gl;
    let alpha = 255;
    if (gl && typeof gl.readPixels === 'function') {
      const fbW = gl.drawingBufferWidth;
      const fbH = gl.drawingBufferHeight;
      const fbX = Math.floor((localX / rect.width) * fbW);
      const fbY = Math.floor(((rect.height - localY) / rect.height) * fbH);
      if (fbX < 0 || fbX >= fbW || fbY < 0 || fbY >= fbH) {
        return null;
      }
      // On click events, re-render first because preserveDrawingBuffer defaults to false.
      if (rerender) {
        renderer.render(this.app.stage);
      }
      const pixel = new Uint8Array(4);
      gl.readPixels(fbX, fbY, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      alpha = pixel[3];
    }

    const modelHeight = this.model.internalModel.originalHeight;
    const modelNormY =
      modelHeight > 0
        ? this.model.toModelPosition(new PIXI.Point(localX, localY)).y / modelHeight
        : bounds.height > 0
          ? (localY - bounds.y) / bounds.height
          : -1;

    return resolveHitArea(modelNormY, alpha);
  }

  public triggerTap(clientX: number, clientY: number): TapReaction | null {
    if (this.destroyed || !this.model) return null;
    const area = this.hitTestModel(clientX, clientY);
    if (!area) return null;
    const now = performance.now();
    if (!canTriggerTap(this.lastTapMs, now, this.state)) return null;

    this.lastTapMs = now;
    this.notifyUserActivity();
    const reaction = pickTapReaction(area, this.mood);
    if (!this.reducedMotion) {
      if (area === 'head') {
        if (!this.playMotionIfAvailable('TapHead')) {
          this.playMotionIfAvailable('TapBody');
        }
      } else if (!this.playMotionIfAvailable('TapBody')) {
        this.playMotionIfAvailable(reaction.motionGroup, reaction.motionIndex);
      }
    }
    this.setEmotion(reaction.emotion);
    this.clearTapReaction();
    this.onTapReaction?.(reaction);
    this.tapReactionTimer = setTimeout(() => {
      this.tapReactionTimer = null;
      this.onTapReaction?.(null);
      if (this.state === 'idle' && this.activeEmotion === reaction.emotion) {
        this.activeEmotion = 'neutral';
        this.targetEmotion = 'neutral';
        this.lastEmotionChangeMs = performance.now();
      }
    }, TAP_REACTION_DISPLAY_MS);
    return reaction;
  }

  private clearTapReaction(): void {
    if (this.tapReactionTimer !== null) {
      clearTimeout(this.tapReactionTimer);
      this.tapReactionTimer = null;
    }
    this.onTapReaction?.(null);
  }

  public setState(next: AvatarState): void {
    if (this.state === next) return;
    if (next === 'thinking' || next === 'listening' || next === 'speaking') {
      this.cancelNeutralReset();
      this.clearIdleTimers();
      this.clearTapReaction();
      this.exitSleepyMode();
      this.lastActivityMs = performance.now();
    }
    this.state = next;
    if (next === 'thinking') {
      this.playMotionIfAvailable('Thinking');
    } else if (next === 'idle') {
      this.scheduleIdleTimers();
    }
    this.onStateChange?.(next);
  }

  public setEmotion(rawTag: string): void {
    const normalized = rawTag.trim().toLowerCase();
    if (!isAllowedEmotion(normalized)) return;

    this.cancelNeutralReset();
    if (this.idleExpressionRevertTimer !== null) {
      clearTimeout(this.idleExpressionRevertTimer);
      this.idleExpressionRevertTimer = null;
    }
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
    if (normalized === 'surprised') {
      this.playMotionIfAvailable('Surprised');
    } else if (normalized === 'happy') {
      this.playMotionIfAvailable('Nod');
    }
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
    this.hoverClientX = e.clientX;
    this.hoverClientY = e.clientY;
    this.hoverDirty = true;

    if (this.reducedMotion) return;
    const rect = this.container.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.4;
    const nx = (e.clientX - cx) / Math.max(200, window.innerWidth * 0.5);
    const ny = (cy - e.clientY) / Math.max(200, window.innerHeight * 0.5);
    this.gazeTargetX = clamp(nx, -1, 1);
    this.gazeTargetY = clamp(ny, -1, 1);
  };

  private handlePointerLeave = (): void => {
    this.hoverClientX = null;
    this.hoverClientY = null;
    this.hoverDirty = false;
    this.setHoverCursor(false);
  };

  private setHoverCursor(hovering: boolean): void {
    if (this.isHoveringModel === hovering || !this.app) return;
    this.isHoveringModel = hovering;
    const view = this.app.view;
    view.style.cursor = hovering ? 'pointer' : 'default';
  }

  private handleReducedMotionChange = (e: MediaQueryListEvent): void => {
    this.reducedMotion = e.matches;
    if (this.reducedMotion) {
      this.gazeTargetX = 0;
      this.gazeTargetY = 0;
      this.gazeX = 0;
      this.gazeY = 0;
      this.clearIdleTimers();
      this.exitSleepyMode();
    } else {
      this.scheduleIdleTimers();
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
    const speakingTarget = this.state === 'speaking' ? 1 : 0;
    const thinkingStep = dtMs / AVATAR_TIMING.thinkingEaseMs;
    this.thinkingBlend += (thinkingTarget - this.thinkingBlend) * Math.min(1, thinkingStep);
    this.listeningBlend += (listeningTarget - this.listeningBlend) * Math.min(1, thinkingStep);
    this.speakingBlend += (speakingTarget - this.speakingBlend) * Math.min(1, thinkingStep);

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
    const allowGaze = !this.reducedMotion && this.state !== 'speaking' && this.state !== 'thinking';
    const tx = allowGaze ? this.gazeTargetX : 0;
    const ty = allowGaze ? this.gazeTargetY : 0;
    const damp = Math.min(1, dt * 3.5);
    this.gazeX += (tx - this.gazeX) * damp;
    this.gazeY += (ty - this.gazeY) * damp;

    const now = performance.now();
    const shouldSleep = shouldEnterSleepyMode(
      this.sleepyHour,
      this.state === 'idle',
      now - this.lastActivityMs,
    );
    if (shouldSleep && !this.isSleepyMode) {
      this.isSleepyMode = true;
      this.scheduleYawn();
    } else if (!shouldSleep && this.isSleepyMode) {
      this.exitSleepyMode();
    }

    if (this.yawnActive) {
      this.yawnProgress += dtMs / IDLE_LIFE_TIMING.yawnDurationMs;
      if (this.yawnProgress >= 1) {
        this.yawnActive = false;
        this.yawnProgress = 0;
        this.scheduleYawn();
      }
    }

    if (!this.reducedMotion) {
      const breathSpeed = this.isSleepyMode ? 0.85 : 1.4;
      this.breathPhase += dt * breathSpeed;
    }

    // Drive Live2D motion/blink/physics -> triggers `beforeModelUpdate` -> commits mesh.
    try {
      this.model.update(dtMs);
      this.app.renderer.render(this.app.stage);
      if (
        this.hoverDirty &&
        this.hoverClientX !== null &&
        this.hoverClientY !== null &&
        now - this.lastHoverCheckMs >= 50
      ) {
        this.hoverDirty = false;
        this.lastHoverCheckMs = now;
        const hovering = this.hitTestModel(this.hoverClientX, this.hoverClientY, false) !== null;
        this.setHoverCursor(hovering);
      }
    } catch (err) {
      const stack = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[Avatar] Render loop error:', stack);
      this.app.ticker.stop();
      this.onError?.(stack.split('\n').slice(0, 3).join(' | '));
    }
  };

  /**
   * Runs in `afterMotionUpdate` (BEFORE `saveParameters()` and `physics.evaluate()`).
   * Writes input parameters that feed `.physics3.json` chains on all 4 models.
   */
  private applyPhysicsInputs(coreModel: CoreModelLike): void {
    // 1. Subtle breathing + gentle idle breeze/body sway (drives hair & cloth physics).
    if (!this.reducedMotion) {
      if (this.bounds.has('ParamBreath')) {
        setParamClamped(
          coreModel,
          this.bounds,
          'ParamBreath',
          0.5 + 0.25 * Math.sin(this.breathPhase),
        );
      }
      const breezeScale = this.isSleepyMode ? 0.35 : 1;
      const swayX = Math.sin(this.breathPhase * 0.43) * 1.8 * breezeScale;
      const swayZ = Math.sin(this.breathPhase * 0.31 + 0.8) * 1.4 * breezeScale;
      setParamClamped(coreModel, this.bounds, 'ParamBodyAngleX', swayX, 0.45);
      setParamClamped(coreModel, this.bounds, 'ParamBodyAngleZ', swayZ, 0.45);
      if (this.state === 'idle' && this.thinkingBlend < 0.05 && this.listeningBlend < 0.05) {
        setParamClamped(coreModel, this.bounds, 'ParamAngleZ', swayZ * 1.6, 0.35);
      }
    }

    // 2. Heavily damped cursor gaze (only when idle/listening & motion allowed).
    if (Math.abs(this.gazeX) > 0.001 || Math.abs(this.gazeY) > 0.001) {
      setParamClamped(coreModel, this.bounds, 'ParamEyeBallX', this.gazeX * 0.75);
      setParamClamped(coreModel, this.bounds, 'ParamEyeBallY', this.gazeY * 0.6);
      setParamClamped(coreModel, this.bounds, 'ParamAngleX', this.gazeX * 10, 0.55);
      setParamClamped(coreModel, this.bounds, 'ParamAngleY', this.gazeY * 6, 0.55);
    }

    // 3. Thinking pose (distinct pensive tilt & upward gaze)
    if (this.thinkingBlend > 0.01) {
      setParamClamped(coreModel, this.bounds, 'ParamAngleZ', -12 * this.thinkingBlend, 0.9);
      setParamClamped(coreModel, this.bounds, 'ParamAngleX', 8 * this.thinkingBlend, 0.75);
      setParamClamped(coreModel, this.bounds, 'ParamAngleY', -3 * this.thinkingBlend, 0.6);
      setParamClamped(coreModel, this.bounds, 'ParamBodyAngleZ', -3 * this.thinkingBlend, 0.5);
      setParamClamped(coreModel, this.bounds, 'ParamEyeBallX', 0.35 * this.thinkingBlend, 0.75);
      setParamClamped(coreModel, this.bounds, 'ParamEyeBallY', 0.35 * this.thinkingBlend, 0.75);
      setParamClamped(coreModel, this.bounds, 'ParamBrowLForm', -0.25 * this.thinkingBlend, 0.6);
    }

    // 4. Listening pose (attentive tilt + slight lean forward)
    if (this.listeningBlend > 0.01) {
      setParamClamped(coreModel, this.bounds, 'ParamAngleZ', 7 * this.listeningBlend, 0.75);
      setParamClamped(coreModel, this.bounds, 'ParamAngleY', 5 * this.listeningBlend, 0.65);
      setParamClamped(coreModel, this.bounds, 'ParamBodyAngleY', 2.5 * this.listeningBlend, 0.55);
      setParamClamped(coreModel, this.bounds, 'ParamBrowLY', 0.2 * this.listeningBlend, 0.5);
      setParamClamped(coreModel, this.bounds, 'ParamBrowRY', 0.2 * this.listeningBlend, 0.5);
    }

    // 5. Speaking pose (engaged posture + subtle rhythmic head nod even during preview)
    if (this.speakingBlend > 0.01 && !this.reducedMotion) {
      const speakWave = Math.sin(this.breathPhase * 2.6);
      const nod =
        (this.smoothedMouth > 0.05 ? this.smoothedMouth * 5 : 2.8 * Math.abs(speakWave)) *
        this.speakingBlend;
      setParamClamped(coreModel, this.bounds, 'ParamAngleY', nod, 0.55);
      setParamClamped(
        coreModel,
        this.bounds,
        'ParamAngleX',
        speakWave * 3.5 * this.speakingBlend,
        0.45,
      );
    }

    // 6. Sleepy head droop when idle & sleepy mode active
    if (this.isSleepyMode && this.state === 'idle' && this.emotionBlend < 0.05) {
      if (this.yawnActive) {
        const yawn = Math.sin(this.yawnProgress * Math.PI);
        setParamClamped(coreModel, this.bounds, 'ParamAngleY', 5 * yawn - 6, 0.75);
        setParamClamped(coreModel, this.bounds, 'ParamBodyAngleY', -3 * (1 - yawn), 0.5);
      } else {
        setParamClamped(coreModel, this.bounds, 'ParamAngleY', -9, 0.75);
        setParamClamped(coreModel, this.bounds, 'ParamAngleZ', -4, 0.55);
        setParamClamped(coreModel, this.bounds, 'ParamBodyAngleY', -3, 0.55);
      }
    }

    // 7. Calibrated RMS mouth flap (feeds physics mouth bounce on all 4 models)
    if (this.smoothedMouth > 0.001 || this.state === 'speaking') {
      if (!setParamClamped(coreModel, this.bounds, 'ParamMouthOpenY', this.smoothedMouth)) {
        setParamClamped(coreModel, this.bounds, 'ParamA', this.smoothedMouth);
      }
    }
  }

  /**
   * Runs in `beforeModelUpdate` (AFTER eyeBlink & physics, BEFORE coreModel.update()).
   * Keeps emotion presets, sleepy eyelids/yawn, listening eyes, and active lip-sync crisp.
   */
  private applyFinalOverrides(coreModel: CoreModelLike): void {
    // Emotion preset (expression owns Eye Open when active; blink owns it otherwise)
    if (this.emotionBlend > 0.01 && this.activeEmotion !== 'neutral') {
      const preset = EMOTION_PRESETS[this.activeEmotion];
      for (const [paramId, targetVal] of Object.entries(preset.values)) {
        if (targetVal === undefined) continue;
        setParamClamped(coreModel, this.bounds, paramId, targetVal, this.emotionBlend);
      }
    } else if (this.isSleepyMode && this.state === 'idle' && this.emotionBlend < 0.05) {
      // Late night / debug sleepy: droopy eyelids and soft yawn.
      if (this.yawnActive) {
        const yawn = Math.sin(this.yawnProgress * Math.PI);
        setParamClamped(coreModel, this.bounds, 'ParamEyeLOpen', 0.12, Math.max(0.65, yawn));
        setParamClamped(coreModel, this.bounds, 'ParamEyeROpen', 0.12, Math.max(0.65, yawn));
        if (!setParamClamped(coreModel, this.bounds, 'ParamMouthOpenY', 0.72 * yawn, 0.9)) {
          setParamClamped(coreModel, this.bounds, 'ParamA', 0.72 * yawn, 0.9);
        }
      } else {
        setParamClamped(coreModel, this.bounds, 'ParamEyeLOpen', 0.48, 0.85);
        setParamClamped(coreModel, this.bounds, 'ParamEyeROpen', 0.48, 0.85);
      }
    } else if (this.listeningBlend > 0.05) {
      // Attentive wide-ish eyes while listening
      setParamClamped(coreModel, this.bounds, 'ParamEyeLOpen', 1.12, 0.55 * this.listeningBlend);
      setParamClamped(coreModel, this.bounds, 'ParamEyeROpen', 1.12, 0.55 * this.listeningBlend);
    }

    // Active speaking lip-sync
    if (this.smoothedMouth > 0.001 || this.state === 'speaking') {
      if (!setParamClamped(coreModel, this.bounds, 'ParamMouthOpenY', this.smoothedMouth)) {
        setParamClamped(coreModel, this.bounds, 'ParamA', this.smoothedMouth);
      }
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.cancelNeutralReset();
    this.clearIdleTimers();
    this.clearTapReaction();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener('pointermove', this.handlePointerMove);
    if (this.app) {
      const view = this.app.view;
      view.removeEventListener('pointerleave', this.handlePointerLeave);
    }
    this.motionMedia?.removeEventListener('change', this.handleReducedMotionChange);
    if (this.app) {
      this.app.ticker.remove(this.tick);
      this.app.ticker.stop();
      if (this.model) {
        this.model.destroy();
        this.model = null;
      }
      this.app.destroy(true, {
        children: true,
        texture: true,
        baseTexture: true,
      });
      this.app = null;
    }
  }
}

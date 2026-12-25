import { int16ToFloat32, type DecodedAudioFrame } from '../lib/audioFrame';

export function computeChunkStartTime(nextStartTime: number, currentTime: number): number {
  return Math.max(nextStartTime, currentTime);
}

export interface AudioPlayerOptions {
  onAck?: (turnId: number, seq: number) => void;
  onClauseEmotion?: (turnId: number, seq: number, tag: string) => void;
  onPlaybackStart?: (turnId: number, firstAudioOutTs: number) => void;
  onQueueEmpty?: (turnId: number) => void;
  onUnlockChange?: (unlocked: boolean) => void;
}

/**
 * Gapless 24kHz mono Web Audio player with AnalyserNode (fftSize=256) for RMS lip-sync,
 * clause-synced emotion triggers, audio_ack flow control, and <50ms stop/barge-in.
 */
export class AudioPlayer {
  private readonly onAck?: (turnId: number, seq: number) => void;
  private readonly onClauseEmotion?: (turnId: number, seq: number, tag: string) => void;
  private readonly onPlaybackStart?: (turnId: number, firstAudioOutTs: number) => void;
  private readonly onQueueEmpty?: (turnId: number) => void;
  private readonly onUnlockChange?: (unlocked: boolean) => void;

  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private unlocked = false;

  private activeTurnId: number | null = null;
  private nextStartTime = 0;
  private audioDoneReceived = false;
  private startedTurn = false;
  private firstAudioOutTs: number | null = null;

  private readonly activeSources = new Set<AudioBufferSourceNode>();
  private readonly pendingEmotions = new Map<number, string>();
  private readonly emotionTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: AudioPlayerOptions = {}) {
    this.onAck = options.onAck;
    this.onClauseEmotion = options.onClauseEmotion;
    this.onPlaybackStart = options.onPlaybackStart;
    this.onQueueEmpty = options.onQueueEmpty;
    this.onUnlockChange = options.onUnlockChange;
  }

  public get isUnlocked(): boolean {
    return this.unlocked;
  }

  public get lastFirstAudioOutTs(): number | null {
    return this.firstAudioOutTs;
  }

  public isPlaying = (): boolean => {
    return this.activeSources.size > 0;
  };

  public getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  public getAudioContext(): AudioContext | null {
    return this.ctx;
  }

  public ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0;
      this.analyser.connect(this.ctx.destination);
      this.ctx.onstatechange = () => {
        const running = this.ctx?.state === 'running';
        if (running !== this.unlocked) {
          this.unlocked = Boolean(running);
          this.onUnlockChange?.(this.unlocked);
        }
      };
    }
    return this.ctx;
  }

  public async unlock(): Promise<boolean> {
    const ctx = this.ensureContext();
    if (ctx.state !== 'running') {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }
    const running = ctx.state === 'running';
    if (running !== this.unlocked) {
      this.unlocked = running;
      this.onUnlockChange?.(running);
    }
    return running;
  }

  public beginTurn(turnId: number): void {
    if (this.activeTurnId !== turnId) {
      this.stopAll();
      this.activeTurnId = turnId;
      this.nextStartTime = 0;
      this.audioDoneReceived = false;
      this.startedTurn = false;
      this.firstAudioOutTs = null;
    }
  }

  public setClauseEmotion(turnId: number, seq: number, tag: string): void {
    if (this.activeTurnId !== null && this.activeTurnId !== turnId) {
      return;
    }
    this.pendingEmotions.set(seq, tag);
  }

  public enqueueFrame(frame: DecodedAudioFrame): void {
    if (this.activeTurnId !== null && frame.turnId !== this.activeTurnId) {
      return;
    }
    if (this.activeTurnId === null) {
      this.beginTurn(frame.turnId);
    }

    const ctx = this.ensureContext();
    const analyser = this.analyser!;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }

    const floats = int16ToFloat32(frame.pcm);
    if (floats.length === 0) {
      this.onAck?.(frame.turnId, frame.seq);
      return;
    }

    const buffer = ctx.createBuffer(1, floats.length, frame.sampleRate);
    buffer.copyToChannel(floats as Float32Array<ArrayBuffer>, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(analyser);

    const startAt = computeChunkStartTime(this.nextStartTime, ctx.currentTime);
    this.nextStartTime = startAt + buffer.duration;

    const delayMs = Math.max(0, (startAt - ctx.currentTime) * 1000);
    const turnId = frame.turnId;
    const seq = frame.seq;

    if (!this.startedTurn) {
      this.startedTurn = true;
      this.firstAudioOutTs = performance.now() + delayMs;
      this.onPlaybackStart?.(turnId, this.firstAudioOutTs);
    }

    const emotionTag = this.pendingEmotions.get(seq);
    if (emotionTag !== undefined) {
      this.pendingEmotions.delete(seq);
      if (delayMs <= 8) {
        this.onClauseEmotion?.(turnId, seq, emotionTag);
      } else {
        const timer = setTimeout(() => {
          this.emotionTimers.delete(timer);
          if (this.activeTurnId === turnId) {
            this.onClauseEmotion?.(turnId, seq, emotionTag);
          }
        }, delayMs);
        this.emotionTimers.add(timer);
      }
    }

    this.activeSources.add(source);
    source.onended = () => {
      source.disconnect();
      if (!this.activeSources.has(source)) {
        return; // Already stopped via stopAll(); do not emit stale ack/queueEmpty.
      }
      this.activeSources.delete(source);
      this.onAck?.(turnId, seq);
      if (this.activeSources.size === 0 && this.audioDoneReceived && this.activeTurnId === turnId) {
        const finishedTurn = turnId;
        this.activeTurnId = null;
        this.nextStartTime = 0;
        this.audioDoneReceived = false;
        this.onQueueEmpty?.(finishedTurn);
      }
    };

    source.start(startAt);
  }

  public markAudioDone(turnId: number): void {
    if (this.activeTurnId !== turnId) {
      // No audio chunks were ever queued (e.g., TTS fallback) — finish immediately.
      if (this.activeTurnId === null) {
        this.onQueueEmpty?.(turnId);
      }
      return;
    }
    this.audioDoneReceived = true;
    if (this.activeSources.size === 0) {
      this.activeTurnId = null;
      this.nextStartTime = 0;
      this.audioDoneReceived = false;
      this.onQueueEmpty?.(turnId);
    }
  }

  /** Immediate local audio stop (<50ms) for barge-in or user Cancel. */
  public stopAll(): void {
    for (const timer of this.emotionTimers) {
      clearTimeout(timer);
    }
    this.emotionTimers.clear();
    this.pendingEmotions.clear();

    const sources = Array.from(this.activeSources);
    this.activeSources.clear();
    for (const source of sources) {
      try {
        source.onended = null;
        source.stop(0);
        source.disconnect();
      } catch {
        // Ignore if already ended.
      }
    }

    this.activeTurnId = null;
    this.nextStartTime = 0;
    this.audioDoneReceived = false;
    this.startedTurn = false;
  }

  public destroy(): void {
    this.stopAll();
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
      this.analyser = null;
    }
  }
}

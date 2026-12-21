import { MicVAD } from '@ricky0123/vad-web';
import { float32ToInt16 } from '../lib/audioFrame';

export const VAD_CONFIG = {
  idleThreshold: 0.55,
  speakingThreshold: 0.85,
  negativeThreshold: 0.4,
  timestampSpeechProb: 0.5,
  redemptionMs: 600,
  minSpeechMs: 200,
  preSpeechPadMs: 250,
  maxUtteranceBytes: 960000, // 30s * 16kHz * 2 bytes (s16le mono)
} as const;

export interface VadControllerOptions {
  isTtsSpeaking: () => boolean;
  onListeningStart?: () => void;
  onBargeIn?: () => void;
  onUtterance?: (pcm16: Int16Array, lastSpeechFrameTs: number) => void;
  onMisfire?: () => void;
  onError?: (message: string) => void;
  onLevel?: (level: number) => void;
}

/**
 * Self-hosted Silero VAD v5 controller with dual-threshold barge-in.
 * - Loads .onnx / .wasm assets strictly from /vad/ (no CDN, no COOP/COEP).
 * - Tracks `lastSpeechFrameTs` using fixed `timestampSpeechProb` (0.50).
 * - Switches positiveSpeechThreshold between 0.55 (idle) and 0.85 (while TTS plays).
 */
export class VadController {
  private readonly options: VadControllerOptions;
  private vad: MicVAD | null = null;
  private lastSpeechFrameTs = 0;
  private speakingMode = false;
  private paused = false;
  private destroyed = false;
  private meterCtx: AudioContext | null = null;
  private meterRafId: number | null = null;
  private lastLevelEmitTs = 0;

  constructor(options: VadControllerOptions) {
    this.options = options;
  }

  public async start(): Promise<void> {
    if (this.vad || this.destroyed) return;

    try {
      const vad = await MicVAD.new({
        baseAssetPath: '/vad/',
        onnxWASMBasePath: '/vad/',
        model: 'v5',
        startOnLoad: true,
        positiveSpeechThreshold: VAD_CONFIG.idleThreshold,
        negativeSpeechThreshold: VAD_CONFIG.negativeThreshold,
        redemptionMs: VAD_CONFIG.redemptionMs,
        minSpeechMs: VAD_CONFIG.minSpeechMs,
        preSpeechPadMs: VAD_CONFIG.preSpeechPadMs,
        submitUserSpeechOnPause: false,
        getStream: async () => {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              channelCount: 1,
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: false,
            },
          });
          this.startMeter(stream);
          return stream;
        },
        ortConfig: (ort) => {
          // Single-threaded WASM works without COOP/COEP headers.
          ort.env.wasm.numThreads = 1;
          ort.env.wasm.wasmPaths = '/vad/';
        },
        onFrameProcessed: (probs) => {
          if (probs.isSpeech >= VAD_CONFIG.timestampSpeechProb) {
            this.lastSpeechFrameTs = performance.now();
          }
        },
        onSpeechStart: () => {
          if (this.paused || this.destroyed) return;
          if (this.options.isTtsSpeaking()) {
            this.options.onBargeIn?.();
          } else {
            this.options.onListeningStart?.();
          }
        },
        onSpeechEnd: (audio) => {
          if (this.paused || this.destroyed) return;
          const pcm16 = float32ToInt16(audio);
          if (pcm16.byteLength > VAD_CONFIG.maxUtteranceBytes) {
            this.options.onError?.('utterance_too_long: Speech exceeded 30s limit.');
            return;
          }
          const capturedTs = this.lastSpeechFrameTs || performance.now();
          this.lastSpeechFrameTs = 0;
          this.options.onUtterance?.(pcm16, capturedTs);
        },
        onVADMisfire: () => {
          this.options.onMisfire?.();
        },
      });

      if (this.destroyed) {
        await vad.destroy();
        return;
      }
      this.vad = vad;
      if (this.paused) {
        await vad.pause();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start microphone VAD.';
      this.options.onError?.(msg);
      throw err;
    }
  }

  public setSpeakingMode(speaking: boolean): void {
    if (this.speakingMode === speaking) return;
    this.speakingMode = speaking;
    if (!this.vad) return;
    this.vad.setOptions({
      positiveSpeechThreshold: speaking
        ? VAD_CONFIG.speakingThreshold
        : VAD_CONFIG.idleThreshold,
    });
  }

  public async pause(): Promise<void> {
    this.paused = true;
    if (this.vad) {
      await this.vad.pause();
    }
  }

  public async resume(): Promise<void> {
    this.paused = false;
    if (this.vad) {
      await this.vad.start();
    }
  }

  private startMeter(stream: MediaStream): void {
    this.stopMeter();
    if (!this.options.onLevel || this.destroyed) return;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);
      const buffer = new Uint8Array(analyser.fftSize);
      this.meterCtx = ctx;

      const tick = (now: number) => {
        if (this.destroyed || !this.meterCtx) return;
        this.meterRafId = window.requestAnimationFrame(tick);
        if (now - this.lastLevelEmitTs < 65) return;
        this.lastLevelEmitTs = now;
        if (this.paused) {
          this.options.onLevel?.(0);
          return;
        }
        analyser.getByteTimeDomainData(buffer);
        let sumSq = 0;
        for (let i = 0; i < buffer.length; i++) {
          const norm = (buffer[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / buffer.length);
        // Scale gently so conversational speech reads clearly on the 0..1 meter.
        const level = Math.min(1, rms * 6.5);
        this.options.onLevel?.(level);
      };
      this.meterRafId = window.requestAnimationFrame(tick);
    } catch {
      // Metering is decorative; never block VAD startup if AudioContext creation fails.
    }
  }

  private stopMeter(): void {
    if (this.meterRafId !== null) {
      window.cancelAnimationFrame(this.meterRafId);
      this.meterRafId = null;
    }
    if (this.meterCtx) {
      void this.meterCtx.close().catch(() => undefined);
      this.meterCtx = null;
    }
    this.options.onLevel?.(0);
  }

  public async destroy(): Promise<void> {
    this.destroyed = true;
    this.stopMeter();
    const vad = this.vad;
    this.vad = null;
    if (vad) {
      await vad.destroy();
    }
  }
}

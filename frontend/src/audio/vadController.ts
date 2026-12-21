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
        getStream: () =>
          navigator.mediaDevices.getUserMedia({
            audio: {
              channelCount: 1,
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: false,
            },
          }),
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

  public async destroy(): Promise<void> {
    this.destroyed = true;
    const vad = this.vad;
    this.vad = null;
    if (vad) {
      await vad.destroy();
    }
  }
}

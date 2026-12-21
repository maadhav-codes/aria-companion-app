import { UTTERANCE_SAMPLE_RATE, float32ToInt16 } from '../lib/audioFrame';
import { VAD_CONFIG } from './vadController';

export function resampleTo16kHz(input: Float32Array, inputSampleRate: number): Float32Array {
  if (input.length === 0 || inputSampleRate === UTTERANCE_SAMPLE_RATE) {
    return input;
  }
  const ratio = inputSampleRate / UTTERANCE_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(input.length - 1, left + 1);
    const frac = pos - left;
    output[i] = input[left] * (1 - frac) + input[right] * frac;
  }
  return output;
}

export interface PttRecorderOptions {
  onStart?: () => void;
  onUtterance?: (pcm16: Int16Array, lastSpeechFrameTs: number) => void;
  onError?: (message: string) => void;
  onLevel?: (level: number) => void;
}

/**
 * Push-to-Talk recorder (hold Spacebar to record, release to send 16kHz s16le PCM).
 * Used when headphones are unavailable; pauses hands-free Silero VAD while enabled.
 */
export class PttRecorder {
  private readonly options: PttRecorderOptions;
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private muteGain: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private recording = false;
  private lastSampleTs = 0;
  private totalSamples = 0;
  private lastLevelEmitTs = 0;

  constructor(options: PttRecorderOptions) {
    this.options = options;
  }

  public get isRecording(): boolean {
    return this.recording;
  }

  public async begin(): Promise<void> {
    if (this.recording) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: false,
        },
      });
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);

      this.chunks = [];
      this.totalSamples = 0;
      this.lastSampleTs = performance.now();
      this.recording = true;

      processor.onaudioprocess = (event) => {
        if (!this.recording) return;
        const data = event.inputBuffer.getChannelData(0);
        this.chunks.push(new Float32Array(data));
        this.totalSamples += data.length;
        const now = performance.now();
        this.lastSampleTs = now;
        if (this.options.onLevel && now - this.lastLevelEmitTs >= 65) {
          this.lastLevelEmitTs = now;
          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            sumSq += data[i] * data[i];
          }
          const rms = Math.sqrt(sumSq / Math.max(1, data.length));
          this.options.onLevel(Math.min(1, rms * 6.5));
        }
      };

      const muteGain = ctx.createGain();
      muteGain.gain.value = 0;
      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(ctx.destination);

      this.stream = stream;
      this.ctx = ctx;
      this.source = source;
      this.processor = processor;
      this.muteGain = muteGain;
      this.options.onStart?.();
    } catch (err) {
      this.cleanup();
      const msg = err instanceof Error ? err.message : 'Microphone access failed.';
      this.options.onError?.(msg);
    }
  }

  public end(): void {
    if (!this.recording) return;
    this.recording = false;

    const sampleRate = this.ctx?.sampleRate ?? UTTERANCE_SAMPLE_RATE;
    const merged = new Float32Array(this.totalSamples);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const capturedTs = this.lastSampleTs || performance.now();
    this.cleanup();

    if (merged.length < sampleRate * 0.15) {
      return; // Ignore accidental brief Spacebar taps (<150ms)
    }

    const resampled = resampleTo16kHz(merged, sampleRate);
    const pcm16 = float32ToInt16(resampled);
    if (pcm16.byteLength > VAD_CONFIG.maxUtteranceBytes) {
      this.options.onError?.('utterance_too_long: Recording exceeded 30s limit.');
      return;
    }
    this.options.onUtterance?.(pcm16, capturedTs);
  }

  public cancel(): void {
    if (!this.recording) return;
    this.recording = false;
    this.cleanup();
  }

  private cleanup(): void {
    this.chunks = [];
    this.totalSamples = 0;
    this.options.onLevel?.(0);
    try {
      this.processor?.disconnect();
      this.muteGain?.disconnect();
      this.source?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    this.processor = null;
    this.muteGain = null;
    this.source = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}

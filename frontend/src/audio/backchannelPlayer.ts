export type BackchannelKind = 'mm' | 'hmm' | 'soft_laugh' | 'sigh';

export const BACKCHANNEL_VOLUME = 0.22; // Well below TTS (1.0)
export const BACKCHANNEL_KINDS: readonly BackchannelKind[] = ['mm', 'hmm', 'soft_laugh', 'sigh'];
export const BACKCHANNEL_URLS: Record<BackchannelKind, string> = {
  mm: '/audio/backchannel/mm.wav',
  hmm: '/audio/backchannel/hmm.wav',
  soft_laugh: '/audio/backchannel/soft_laugh.wav',
  sigh: '/audio/backchannel/sigh.wav',
};

/**
 * Lightweight, low-volume backchannel cue player (max 1 per turn).
 * - Preloads real Kokoro af_heart voice clips from /audio/backchannel/*.wav when available.
 * - Falls back cleanly to gentle Web Audio API synthesis if a clip is not yet decoded.
 * - Immediately stops whenever TTS playback starts or a turn cancels so it never overlaps speech.
 */
export class BackchannelPlayer {
  private ctx: AudioContext | null = null;
  private ownsContext = false;
  private activeNodes: AudioNode[] = [];
  private activeGain: GainNode | null = null;
  private bufferCache: Partial<Record<BackchannelKind, AudioBuffer>> = {};
  private rawCache: Partial<Record<BackchannelKind, ArrayBuffer>> = {};
  private rawPrefetchStarted = false;
  private preloadStarted = false;
  private lastPlayedTurnKey: string | null = null;
  private volume: number;

  constructor(volume: number = BACKCHANNEL_VOLUME) {
    this.volume = volume;
    if (typeof fetch === 'function') {
      void this.prefetchRawClips();
    }
  }

  private async prefetchRawClips(): Promise<void> {
    if (this.rawPrefetchStarted) return;
    this.rawPrefetchStarted = true;
    await Promise.all(
      BACKCHANNEL_KINDS.map(async (kind) => {
        if (this.rawCache[kind] || this.bufferCache[kind]) return;
        try {
          const res = await fetch(BACKCHANNEL_URLS[kind]);
          if (!res.ok) return;
          this.rawCache[kind] = await res.arrayBuffer();
        } catch {
          // Fall back gracefully to gentle Web Audio synthesis.
        }
      })
    );
  }

  public setContext(ctx: AudioContext | null): void {
    if (this.ctx === ctx) return;
    this.stop();
    if (this.ownsContext && this.ctx) {
      void this.ctx.close();
    }
    this.ctx = ctx;
    this.ownsContext = false;
    this.preloadStarted = false;
    if (ctx && typeof fetch === 'function') {
      void this.preloadClips(ctx);
    }
  }

  private async preloadClips(ctx: AudioContext): Promise<void> {
    if (this.preloadStarted) return;
    this.preloadStarted = true;
    await this.prefetchRawClips();
    await Promise.all(
      BACKCHANNEL_KINDS.map(async (kind) => {
        if (this.bufferCache[kind]) return;
        try {
          let bytes = this.rawCache[kind];
          if (!bytes) {
            const res = await fetch(BACKCHANNEL_URLS[kind]);
            if (!res.ok) return;
            bytes = await res.arrayBuffer();
          }
          // Copy slice so decodeAudioData detaching doesn't corrupt rawCache.
          const decoded = await ctx.decodeAudioData(bytes.slice(0));
          if (this.ctx === ctx) {
            this.bufferCache[kind] = decoded;
          }
        } catch {
          // Fall back gracefully to gentle Web Audio synthesis.
        }
      })
    );
  }

  public get lastTurnKey(): string | null {
    return this.lastPlayedTurnKey;
  }

  public canPlayForTurn(turnKey: string): boolean {
    return this.lastPlayedTurnKey !== turnKey;
  }

  public resetTurn(turnKey?: string): void {
    if (!turnKey || this.lastPlayedTurnKey === turnKey) {
      this.lastPlayedTurnKey = null;
    }
  }

  public stop(): void {
    const gain = this.activeGain;
    const ctx = this.ctx;
    if (gain && ctx) {
      try {
        gain.gain.cancelScheduledValues(ctx.currentTime);
        gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      } catch {
        // ignore closed context
      }
    }
    for (const node of this.activeNodes) {
      if ('stop' in node && typeof (node as OscillatorNode).stop === 'function') {
        try {
          (node as OscillatorNode).stop();
        } catch {
          // already stopped
        }
      }
      try {
        node.disconnect();
      } catch {
        // already disconnected
      }
    }
    this.activeNodes = [];
    this.activeGain = null;
  }

  public playOnceForTurn(turnKey: string, kind: BackchannelKind = 'mm'): boolean {
    if (!this.canPlayForTurn(turnKey)) return false;
    if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return false;

    this.stop();
    this.lastPlayedTurnKey = turnKey;

    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext();
      this.ownsContext = true;
    }
    const ctx = this.ctx;
    if (ctx.state === 'suspended') {
      // Do not force-unlock autoplay; wait until user has unlocked audio.
      return false;
    }

    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.connect(ctx.destination);
    this.activeGain = master;

    // Prefer real pre-generated Kokoro af_heart voice clip when loaded.
    const cached = this.bufferCache[kind];
    if (cached) {
      const src = ctx.createBufferSource();
      src.buffer = cached;
      src.connect(master);
      master.gain.setValueAtTime(this.volume, now);
      src.start(now);
      this.activeNodes = [src, master];
      return true;
    }

    if (kind === 'sigh') {
      // Soft filtered breath noise
      const dur = 0.42;
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        data[i] = (Math.random() * 2 - 1) * 0.4;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(650, now);
      filter.frequency.exponentialRampToValueAtTime(340, now + dur);
      filter.Q.value = 1.6;
      src.connect(filter);
      filter.connect(master);
      master.gain.exponentialRampToValueAtTime(this.volume * 0.7, now + 0.08);
      master.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      src.start(now);
      src.stop(now + dur + 0.02);
      this.activeNodes = [src, filter, master];
      return true;
    }

    // Gentle warm hum/chime cues for mm / hmm / soft_laugh
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    osc.type = 'triangle';
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(kind === 'soft_laugh' ? 920 : 620, now);

    if (kind === 'soft_laugh') {
      const dur = 0.34;
      osc.frequency.setValueAtTime(390, now);
      osc.frequency.setValueAtTime(440, now + 0.12);
      osc.frequency.setValueAtTime(410, now + 0.24);
      master.gain.exponentialRampToValueAtTime(this.volume * 0.65, now + 0.03);
      master.gain.exponentialRampToValueAtTime(0.0001, now + 0.1);
      master.gain.setValueAtTime(0.0001, now + 0.12);
      master.gain.exponentialRampToValueAtTime(this.volume * 0.55, now + 0.16);
      master.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(filter);
      filter.connect(master);
      osc.start(now);
      osc.stop(now + dur + 0.02);
      this.activeNodes = [osc, filter, master];
      return true;
    }

    const dur = kind === 'hmm' ? 0.34 : 0.24;
    const startFreq = kind === 'hmm' ? 285 : 310;
    const endFreq = kind === 'hmm' ? 355 : 295;
    osc.frequency.setValueAtTime(startFreq, now);
    osc.frequency.exponentialRampToValueAtTime(endFreq, now + dur);
    master.gain.exponentialRampToValueAtTime(this.volume, now + 0.05);
    master.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(filter);
    filter.connect(master);
    osc.start(now);
    osc.stop(now + dur + 0.02);
    this.activeNodes = [osc, filter, master];
    return true;
  }

  public dispose(): void {
    this.stop();
    if (this.ownsContext && this.ctx) {
      void this.ctx.close();
    }
    this.ctx = null;
    this.ownsContext = false;
  }
}

export function pickBackchannelKind(
  sleepy: boolean,
  rng: () => number = Math.random
): BackchannelKind {
  if (sleepy) return rng() < 0.55 ? 'sigh' : 'mm';
  const r = rng();
  if (r < 0.45) return 'mm';
  if (r < 0.8) return 'hmm';
  return 'soft_laugh';
}

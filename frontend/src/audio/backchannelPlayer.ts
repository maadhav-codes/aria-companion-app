export type BackchannelKind = 'mm' | 'hmm' | 'soft_laugh' | 'sigh';

export const BACKCHANNEL_VOLUME = 0.22; // Well below TTS (1.0)
export const BACKCHANNEL_DELAY_MS = 850; // Skip cue completely on fast replies (<850ms)
export const BACKCHANNEL_KINDS: readonly BackchannelKind[] = ['mm', 'hmm', 'soft_laugh', 'sigh'];
export const BACKCHANNEL_URLS: Record<BackchannelKind, string> = {
  mm: '/audio/backchannel/mm.wav',
  hmm: '/audio/backchannel/hmm.wav',
  soft_laugh: '/audio/backchannel/soft_laugh.wav',
  sigh: '/audio/backchannel/sigh.wav',
};

/**
 * Lightweight, low-volume backchannel cue player (max 1 per turn).
 * - Preloads real Kokoro af_heart voice clips from /audio/backchannel/*.wav.
 * - Skips playback quietly if a clip is not yet decoded (never emits synthetic
 *   white noise or oscillator beeps).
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
  private pendingTimer: number | null = null;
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
      }),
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
      }),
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
    if (this.pendingTimer !== null) {
      window.clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    const gain = this.activeGain;
    const ctx = this.ctx;
    const nodes = this.activeNodes;
    this.activeNodes = [];
    this.activeGain = null;

    if (gain && ctx && ctx.state !== 'closed') {
      try {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), now);
        gain.gain.linearRampToValueAtTime(0.0001, now + 0.04);
      } catch {
        // ignore closed context
      }
      window.setTimeout(() => {
        for (const node of nodes) {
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
      }, 45);
      return;
    }

    for (const node of nodes) {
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
  }

  /**
   * Schedules a backchannel cue after `delayMs` so fast replies (<850ms) never
   * trigger a cue that immediately gets cut off by real TTS speech.
   */
  public scheduleOnceForTurn(
    turnKey: string,
    kind: BackchannelKind = 'mm',
    delayMs: number = BACKCHANNEL_DELAY_MS,
  ): void {
    if (!this.canPlayForTurn(turnKey)) return;
    if (typeof window === 'undefined') return;
    this.stop();
    this.pendingTimer = window.setTimeout(() => {
      this.pendingTimer = null;
      this.playOnceForTurn(turnKey, kind);
    }, delayMs);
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

    // Only play real pre-generated Kokoro voice clips; never fall back to
    // synthesized white noise or oscillator tones (which sound like random static/beeps).
    const cached = this.bufferCache[kind];
    if (!cached) {
      if (typeof fetch === 'function') {
        void this.preloadClips(ctx);
      }
      return false;
    }

    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.linearRampToValueAtTime(this.volume, now + 0.015);
    master.connect(ctx.destination);
    this.activeGain = master;

    const src = ctx.createBufferSource();
    src.buffer = cached;
    src.connect(master);
    src.start(now);
    this.activeNodes = [src, master];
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
  rng: () => number = Math.random,
): BackchannelKind {
  if (sleepy) return rng() < 0.55 ? 'sigh' : 'mm';
  const r = rng();
  if (r < 0.45) return 'mm';
  if (r < 0.8) return 'hmm';
  return 'soft_laugh';
}
